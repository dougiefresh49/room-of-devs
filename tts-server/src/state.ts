import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { pathToFileURL } from "url";
import { spawnSync } from "child_process";
import {
  STATE_DIR,
  QUEUE_DIR,
  PLAYED_DIR,
  SESSION_VOICES_PATH,
  getActiveSessions,
  isNestedSession,
  isSdkEntrypoint,
  type SessionInfo,
} from "./config.js";
import { projectNameForDir } from "./session-voice.js";
import { isProcessing } from "./playback-locks.js";
import { log } from "./logger.js";
import { updateJsonFile } from "./json-file-lock.js";
import { loadTeamMap, writeTeamMap, tmuxForSession } from "./team-map.js";
import { clearLiveSession, isLiveSession } from "./live-mode.js";
import { isSiteSessionId } from "./site-id.js";
import { t3DoneSessionIds, t3UnsettledSessions } from "./t3-thread-state.js";
import { isProviderSession } from "./t3-provider.js";

// Room state for a single Claude Code session. One JSON file per session at
// STATE_DIR/<sessionId>.json — separate-process writers (Stop-hook ingest,
// UserPromptSubmit signal, the daemon's playback wrapper) each replace the
// whole file, so the only conflict window is two writers on the SAME session,
// which the lifecycle makes near-impossible. No locks; last-writer-wins
// converges because racy pairs both derive from the queue directory.
// Shape owned by the shared protocol package; re-exported for daemon callers.
import type { SessionState } from "./protocol/index.js";
export type { SessionState };

interface StateFile {
  sessionId: string;
  name: string;
  state: SessionState;
  raisedAt: string | null;
  updatedAt: string;
  // SDK-harness sessions (T3 Code): the backing claude process dies on the
  // app's idle teardown while the thread stays open/resumable, so their cards
  // outlive the pid — kept until SDK_CARD_TTL_MS of inactivity.
  sdk?: boolean;
}

/** How long an sdk-harness card may sit inactive (dead pid) before pruning. */
export const SDK_CARD_TTL_MS = 12 * 60 * 60 * 1000;

/** True if this card belongs to an SDK-harness (T3 Code) session. */
export function isSdkCard(sessionId: string): boolean {
  return readState(sessionId)?.sdk === true;
}

/** How long a site card (#204) stays after its last message, live off. */
const SITE_CARD_TTL_MS = 24 * 60 * 60 * 1000;

/** A site card that has one in the room. */
export function isSiteCard(sessionId: string): boolean {
  return isSiteSessionId(sessionId) && readState(sessionId) !== null;
}

/**
 * A site has no process, so no pid decides its card: it stays while live
 * (autoplay) is on, while a message waits, or for a day after the last one.
 */
export function siteCardKept(sessionId: string, ageMs: number | null): boolean {
  if (!isSiteSessionId(sessionId)) return false;
  if (isLiveSession(sessionId)) return true;
  if (sessionHasQueuedItems(sessionId.slice(0, 12))) return true;
  return ageMs != null && ageMs < SITE_CARD_TTL_MS;
}

function statePath(sessionId: string): string {
  return join(STATE_DIR, `${sessionId}.json`);
}

function readState(sessionId: string): StateFile | null {
  try {
    const p = statePath(sessionId);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf-8")) as StateFile;
  } catch {
    return null;
  }
}

function tmuxSessionAlive(tmuxName: string): boolean {
  try {
    const r = spawnSync("tmux", ["has-session", "-t", `=${tmuxName}`], {
      stdio: "ignore",
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

function removeSessionVoice(sessionId: string): void {
  try {
    updateJsonFile(SESSION_VOICES_PATH, (data) => {
      if (!(sessionId in data)) return false;
      delete data[sessionId];
      return true;
    });
  } catch {
    /* ignore */
  }
}

/** Put back a session's voice binding, unless it already has one. */
export function restoreSessionVoice(sessionId: string, voiceId: string): void {
  try {
    updateJsonFile(SESSION_VOICES_PATH, (data) => {
      if (data[sessionId]) return false;
      data[sessionId] = voiceId;
      return true;
    });
  } catch {
    /* ignore */
  }
}

// Does this session have any pending Claude Code queue file? Scope is CC items
// only (`*-cc-<shortSession>.json`); Cursor/manual enqueues never raise hands.
// `excludeFile` skips the item currently being played — the daemon moves it to
// played/ only AFTER the playback wrapper returns, so at recompute time it's
// still in queue/ and would otherwise re-derive a phantom hand.
function sessionHasQueuedItems(shortSession: string, excludeFile?: string): boolean {
  try {
    if (!existsSync(QUEUE_DIR)) return false;
    const suffix = `-cc-${shortSession}.json`;
    return readdirSync(QUEUE_DIR).some((f) => f.endsWith(suffix) && f !== excludeFile);
  } catch {
    return false;
  }
}

// Derive the truthful state for a session from the world at call time:
// pending queue file → hand_raised; else Claude Code's own busy status →
// working (mid-task — calling it idle would lie to the menu/LEDs); else idle.
function deriveState(sessionId: string, excludeFile?: string): SessionState {
  const shortSession = sessionId.slice(0, 12);
  if (sessionHasQueuedItems(shortSession, excludeFile)) return "hand_raised";
  const info = getActiveSessions().find((s) => s.sessionId === sessionId);
  if (info?.status === "busy") return "working";
  return "idle";
}

// While the session is in the registry its name there wins, unless Claude
// derived it from the cwd folder ("<worktree-folder>-<hex>"): a raw folder name
// is never a card title (#167), so the card reads as its project instead. That
// also replaces team.sh's folder-basename seed on the session's first hook.
function cardNameFromRegistry(sessionId: string, info: SessionInfo): string {
  if (info.nameSource !== "derived") return info.name;
  return (info.cwd && projectNameForDir(info.cwd)) || sessionId.slice(0, 12);
}

// Atomic write (tmp + rename) so readers never see partial JSON.
// raisedAt: set on entering hand_raised (kept if already raised → FIFO by
// oldest wait), carried through speaking (so the post-speak recompute keeps the
// original wait time), null for working/idle.
export function setSessionState(
  sessionId: string,
  state: SessionState,
  opts?: { name?: string; sdk?: boolean },
): void {
  if (!sessionId) return;
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const existing = readState(sessionId);
    // A child CLI run from inside another session never gets a card (#167).
    if (!existing && isNestedSession(sessionId)) {
      log("state", `No card for nested session ${sessionId.slice(0, 12)}`);
      return;
    }
    const now = new Date().toISOString();
    let raisedAt: string | null = null;
    if (state === "hand_raised") raisedAt = existing?.raisedAt ?? now;
    else if (state === "speaking") raisedAt = existing?.raisedAt ?? null;

    const info = getActiveSessions().find((s) => s.sessionId === sessionId);
    const name =
      opts?.name ??
      (info ? cardNameFromRegistry(sessionId, info) : existing?.name) ??
      sessionId.slice(0, 12);
    // Sticky: the registry file vanishes on teardown, so carry the flag forward.
    const sdk = opts?.sdk === true || existing?.sdk === true || isSdkEntrypoint(info?.entrypoint);

    const data: StateFile = { sessionId, name, state, raisedAt, updatedAt: now };
    if (sdk) data.sdk = true;
    const tmp = `${statePath(sessionId)}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, statePath(sessionId));
  } catch (err: any) {
    log("state", `setSessionState(${sessionId.slice(0, 12)}, ${state}) failed: ${err.message}`);
  }
}

// End-of-playback recompute — never write idle blind. Derive inside the write
// (not from a value captured before playback ended), then run a post-write
// verification pass: re-scan and re-derive after the rename; if a fresh Stop
// hook landed in the scan→rename window and changed the truth, write again.
// Cheaper than a cross-process lock and stays in house style.
export function recomputeAfterPlayback(sessionId: string, excludeFile?: string): void {
  if (!sessionId) return;
  const target = deriveState(sessionId, excludeFile);
  setSessionState(sessionId, target);
  const verify = deriveState(sessionId, excludeFile);
  if (verify !== target) {
    setSessionState(sessionId, verify);
    log("state", `recompute verify: ${target} → ${verify} for ${sessionId.slice(0, 12)}`);
  }
}

// Move this session's pending CC queue files to played/ (supersede-consistent:
// re-engaging a session dismisses its undelivered update; it stays replayable).
// Lives here so issue #6's clear_session_queue.sh can shell to a single owner.
export function purgeSessionQueue(sessionId: string): number {
  if (!sessionId) return 0;
  const shortSession = sessionId.slice(0, 12);
  const suffix = `-cc-${shortSession}.json`;
  let moved = 0;
  try {
    if (!existsSync(QUEUE_DIR)) return 0;
    mkdirSync(PLAYED_DIR, { recursive: true });
    for (const f of readdirSync(QUEUE_DIR)) {
      if (!f.endsWith(suffix)) continue;
      // A file the daemon has already claimed (live processing marker) may be
      // mid-Gemini/TTS — moving it out from under the claim would let a stale
      // dismissed-update path still burn credits. Mirror ingest's supersede
      // check: leave it, the daemon owns it now.
      if (isProcessing(f)) {
        log("state", `Skipping purge of ${f} — mid-synthesis`);
        continue;
      }
      try {
        renameSync(join(QUEUE_DIR, f), join(PLAYED_DIR, f));
        moved++;
      } catch {}
    }
  } catch {}
  if (moved) log("state", `Purged ${moved} queued item(s) for ${shortSession}`);
  return moved;
}

/** True while the session has a CC queue item waiting (or mid-playback). */
export function hasQueuedItems(sessionId: string): boolean {
  return sessionHasQueuedItems(sessionId.slice(0, 12));
}

/** The card's name and state, or null when the session has no card. */
export function sessionCard(sessionId: string): { name: string; state: SessionState } | null {
  const card = readState(sessionId);
  return card ? { name: card.name, state: card.state } : null;
}

/**
 * Bring back an sdk (T3) card cleaned at settle, now that its thread is
 * active again: hand_raised when its queue still holds items, else idle.
 */
export function restoreSdkCard(sessionId: string, name: string): void {
  if (!sessionId) return;
  setSessionState(sessionId, deriveState(sessionId), { name, sdk: true });
}

// Drop a session's room card immediately (used by panel end-session; startup
// reconciliation would otherwise leave the ghost until the next daemon boot).
export function removeSessionState(sessionId: string): void {
  try {
    unlinkSync(statePath(sessionId));
  } catch {}
}

/**
 * Central room cleanup (SessionEnd hook path, pid reaper, kill button).
 * Removes state card + session_voices entry; drops team_map only when that
 * entry's tmux session is gone. Never call for clear/resume.
 */
export function cleanupSession(sessionId: string): void {
  if (!sessionId) return;
  removeSessionState(sessionId);
  removeSessionVoice(sessionId);
  clearLiveSession(sessionId);

  const team = loadTeamMap();
  let changed = false;
  for (const [persona, entry] of Object.entries(team)) {
    if (entry?.sessionId !== sessionId) continue;
    const tmux = entry.tmux || tmuxForSession(sessionId);
    if (tmux && tmuxSessionAlive(tmux)) continue;
    delete team[persona];
    changed = true;
  }
  if (changed) writeTeamMap(team);
  log("state", `cleanupSession ${sessionId.slice(0, 12)}`);
}

/** updatedAt age in ms for a state card, or null if unreadable. */
export function sessionStateAgeMs(sessionId: string): number | null {
  const state = readState(sessionId);
  if (!state?.updatedAt) return null;
  const t = Date.parse(state.updatedAt);
  if (Number.isNaN(t)) return null;
  return Date.now() - t;
}

export function listStateSessionIds(): string[] {
  try {
    if (!existsSync(STATE_DIR)) return [];
    return readdirSync(STATE_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -5));
  } catch {
    return [];
  }
}

// On daemon start, reconcile STATE_DIR against ~/.claude/sessions in both
// directions: prune state files for dead sessions, and seed a file for every
// live session that lacks one (queue file → hand_raised, busy → working, else
// idle) so the menu/LEDs aren't an empty room until each agent fires a hook.
export function seedStateOnStartup(): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const live = getActiveSessions();
    const liveIds = new Set(live.map((s) => s.sessionId));
    // Settled T3 cards go through the reaper, which records them before
    // cleanup, so an unsettle can still bring them back (#102).
    const settled = t3DoneSessionIds(
      readdirSync(STATE_DIR)
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.slice(0, -5))
        .filter(isSdkCard),
    );
    const unsettled = t3UnsettledSessions();

    for (const f of readdirSync(STATE_DIR)) {
      if (!f.endsWith(".json")) continue;
      const sid = f.slice(0, -5);
      if (!liveIds.has(sid)) {
        // Keep sdk-harness cards (T3 threads) until their inactivity TTL —
        // their process being gone is normal, not a dead session. A thread T3
        // hasn't settled keeps its card for as long as it stays so (#189). One
        // with a queued item stays for the reaper to decide, so the item isn't
        // swept as an orphan at boot (#102).
        if (unsettled?.has(sid)) continue;
        // Provider thread cards (#224) are the reaper's call, once T3 is read.
        if (isProviderSession(sid)) continue;
        const age = sessionStateAgeMs(sid);
        if (siteCardKept(sid, age)) continue;
        if (isSdkCard(sid) && age != null && age < SDK_CARD_TTL_MS) continue;
        if (isSdkCard(sid) && sessionHasQueuedItems(sid.slice(0, 12))) continue;
        if (settled.has(sid)) continue;
        try {
          unlinkSync(join(STATE_DIR, f));
          log("state", `Pruned dead session state: ${sid.slice(0, 12)}`);
        } catch {}
      }
    }

    for (const s of live) {
      if (existsSync(statePath(s.sessionId))) continue;
      let state: SessionState = "idle";
      if (sessionHasQueuedItems(s.sessionId.slice(0, 12))) state = "hand_raised";
      else if (s.status === "busy") state = "working";
      setSessionState(s.sessionId, state);
      if (existsSync(statePath(s.sessionId))) {
        log("state", `Seeded ${s.sessionId.slice(0, 12)} → ${state}`);
      }
    }
  } catch (err: any) {
    log("state", `seedStateOnStartup failed: ${err.message}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cmd = process.argv[2];
  const sessionId = process.argv[3] ?? "";
  if (cmd === "recompute" && sessionId) {
    recomputeAfterPlayback(sessionId);
    process.exit(0);
  }
  if (cmd === "cleanup" && sessionId) {
    cleanupSession(sessionId);
    process.exit(0);
  }
  console.error("Usage: tsx src/state.ts recompute|cleanup <sessionId>");
  process.exit(1);
}
