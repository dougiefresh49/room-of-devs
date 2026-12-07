import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { TTS_DIR, loadSessionVoices } from "./config.js";
import { getCharacter, voiceIdForCharacterName } from "./dynamic-response.js";
import { log } from "./logger.js";
import { projectsForSessions, resolveEffectiveVoices } from "./session-voice.js";
import {
  hasQueuedItems,
  isSdkCard,
  restoreSdkCard,
  restoreSessionVoice,
  sessionCard,
} from "./state.js";
import { t3ActiveThreads, type T3DoneThread } from "./t3-thread-state.js";

// Sessions whose room card was cleaned because their T3 thread was settled
// (or archived/deleted), kept for a few days so an unsettle can bring the
// card back (#102) and a settled list can show them (#134). Keyed by Claude
// session id; the daemon (reaper + restore pass) is the only writer.
export const T3_SETTLED_PATH = join(TTS_DIR, "t3_settled.json");

/** How long a settled session stays restorable (matches the queue's age-out). */
export const T3_SETTLED_TTL_MS = 3 * 24 * 60 * 60 * 1000;

export interface SettledSession {
  sessionId: string;
  threadId: string;
  /** T3 thread title at cleanup. */
  title: string;
  /** The card's name at cleanup. */
  name: string;
  /** Persona (character name) the card spoke as, when one resolved. */
  character: string | null;
  project: string | null;
  /** The session's own voice binding at cleanup, put back on restore. */
  voiceId: string | null;
  /** ISO times. */
  cleanedAt: string;
  expiresAt: string;
}

export type SettledMap = Record<string, SettledSession>;

/** The file as stored; null when it exists but can't be read, so no writer clobbers it. */
function readSettledRaw(): Record<string, unknown> | null {
  try {
    if (!existsSync(T3_SETTLED_PATH)) return {};
    const raw = JSON.parse(readFileSync(T3_SETTLED_PATH, "utf-8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}

function isSettledSession(sid: string, e: any): e is SettledSession {
  return (
    !!e &&
    typeof e === "object" &&
    e.sessionId === sid &&
    typeof e.threadId === "string" &&
    !e.threadId.includes("\0") &&
    typeof e.title === "string" &&
    typeof e.name === "string" &&
    typeof e.cleanedAt === "string" &&
    typeof e.expiresAt === "string" &&
    (e.voiceId === null || typeof e.voiceId === "string")
  );
}

// One bad row must not take the others down with it.
function unexpired(raw: Record<string, unknown>, now: number): SettledMap {
  const out: SettledMap = {};
  for (const [sid, entry] of Object.entries(raw)) {
    if (!isSettledSession(sid, entry)) continue;
    const expires = Date.parse(entry.expiresAt);
    if (Number.isFinite(expires) && expires > now) out[sid] = entry;
  }
  return out;
}

/** Unexpired settled sessions, keyed by session id (empty when unreadable). */
export function loadSettledSessions(now = Date.now()): SettledMap {
  return unexpired(readSettledRaw() ?? {}, now);
}

/** This session's unexpired settled record, or null. */
export function settledEntry(sessionId: string): SettledSession | null {
  return (sessionId && loadSettledSessions()[sessionId]) || null;
}

/**
 * The voice a settled session spoke in, for a play after its card (and with
 * it the session's own voice binding) was cleaned (#166): its own binding
 * when it had one, else the persona its card showed (a project or default
 * voice, which a settled thread can no longer resolve). Null while the
 * session still has a binding, so the normal resolution wins.
 */
export function settledVoiceId(sessionId: string): string | null {
  if (!sessionId || loadSessionVoices()[sessionId]) return null;
  const entry = settledEntry(sessionId);
  if (!entry) return null;
  if (entry.voiceId) return entry.voiceId;
  return typeof entry.character === "string" ? voiceIdForCharacterName(entry.character) : null;
}

function writeSettled(map: SettledMap): void {
  const tmp = `${T3_SETTLED_PATH}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n");
  renameSync(tmp, T3_SETTLED_PATH);
}

/**
 * Remember a settled session. Call BEFORE cleanupSession: it reads the card
 * and voice. False when the file can't be read or written, so the caller
 * keeps the card and retries next pass.
 */
export function recordSettledSession(sessionId: string, thread: T3DoneThread): boolean {
  try {
    const raw = readSettledRaw();
    if (!raw) {
      log("server", `t3_settled.json unreadable; not recording ${sessionId.slice(0, 12)} yet`);
      return false;
    }
    const card = sessionCard(sessionId);
    const voiceId = loadSessionVoices()[sessionId] ?? null;
    const projects = projectsForSessions([{ sessionId, sdk: true }]);
    const effective = resolveEffectiveVoices([sessionId], projects).get(sessionId)?.voiceId;
    const now = Date.now();
    const map = unexpired(raw, now);
    // Reaped twice (a late final turn raised the card again): keep the
    // identity saved the first time, which the first cleanup already erased.
    const prior = map[sessionId]?.threadId === thread.threadId ? map[sessionId] : undefined;
    map[sessionId] = {
      sessionId,
      threadId: thread.threadId,
      title: thread.title,
      name: prior?.name ?? card?.name ?? sessionId.slice(0, 12),
      character: prior?.character ?? (effective ? (getCharacter(effective)?.name ?? null) : null),
      project: prior?.project ?? projects.get(sessionId)?.project ?? null,
      voiceId: prior?.voiceId ?? voiceId,
      cleanedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + T3_SETTLED_TTL_MS).toISOString(),
    };
    writeSettled(map);
    return true;
  } catch (err: any) {
    log("server", `recordSettledSession(${sessionId.slice(0, 12)}) failed: ${err?.message ?? err}`);
    return false;
  }
}

/**
 * Restore pass (index.ts, every few seconds): drop expired entries, and
 * bring back the card of every recorded session whose T3 thread is active
 * again (unsettled) and still driven by that session. A record stays while
 * its thread is still settled, even if a card reappeared (a late playback
 * write): the reaper re-records that card. It leaves the file when the
 * thread is active again, or moved to a new session. Returns the restored
 * session ids.
 */
export function restoreUnsettledT3Cards(): string[] {
  const restored: string[] = [];
  try {
    const raw = readSettledRaw();
    if (!raw) return restored; // unreadable: leave it for a later pass
    const map = unexpired(raw, Date.now());
    let changed = Object.keys(map).length !== Object.keys(raw).length;
    const entries = Object.values(map);
    if (entries.length > 0) {
      const active = t3ActiveThreads(entries.map((e) => e.threadId));
      for (const entry of entries) {
        if (!active.has(entry.threadId)) continue; // still settled, or unknown
        const sid = entry.sessionId;
        const current = active.get(entry.threadId);
        if (current && current !== sid) {
          // Unsettled, but a new session drives it now; that one gets its
          // own card from its hooks. Restoring this one would be a ghost.
          // An unheard update keeps the record (and its Settled card, which
          // grants it) until it plays, is dismissed or ages out (#166).
          if (hasQueuedItems(sid)) continue;
          delete map[sid];
          changed = true;
          continue;
        }
        const card = sessionCard(sid);
        // A late playback write can recreate the card without the sdk flag;
        // put it back so the card keeps its T3 reply controls.
        if (!card || !isSdkCard(sid)) restoreSdkCard(sid, card?.name ?? entry.name);
        if (!isSdkCard(sid)) continue; // write failed: keep the record, retry
        const hadCard = card !== null;
        if (entry.voiceId) restoreSessionVoice(sid, entry.voiceId);
        delete map[sid];
        changed = true;
        if (!hadCard) {
          restored.push(sid);
          log("server", `T3 thread unsettled: restored card ${sid.slice(0, 12)}`);
        }
      }
    }
    if (changed) writeSettled(map);
  } catch (err: any) {
    log("server", `restoreUnsettledT3Cards failed: ${err?.message ?? err}`);
  }
  return restored;
}
