import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { TTS_DIR, loadSessionVoices } from "./config.js";
import { getCharacter } from "./dynamic-response.js";
import { log } from "./logger.js";
import { projectsForSessions, resolveEffectiveVoices } from "./session-voice.js";
import { restoreSdkCard, restoreSessionVoice, sessionCard } from "./state.js";
import { t3ActiveThreadIds, type T3DoneThread } from "./t3-thread-state.js";

// Sessions whose room card was cleaned because their T3 thread was settled
// (or archived/deleted), kept for a few days so an unsettle can bring the
// card back (#102) and a settled list can show them (#134). Keyed by Claude
// session id; the daemon's reaper is the only writer.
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

function readSettledRaw(): SettledMap {
  try {
    if (!existsSync(T3_SETTLED_PATH)) return {};
    const raw = JSON.parse(readFileSync(T3_SETTLED_PATH, "utf-8")) as SettledMap;
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function unexpired(map: SettledMap, now: number): SettledMap {
  const out: SettledMap = {};
  for (const [sid, entry] of Object.entries(map)) {
    if (!entry?.threadId) continue;
    const expires = Date.parse(entry.expiresAt);
    if (Number.isFinite(expires) && expires > now) out[sid] = entry;
  }
  return out;
}

/** Unexpired settled sessions, keyed by session id. */
export function loadSettledSessions(now = Date.now()): SettledMap {
  return unexpired(readSettledRaw(), now);
}

function writeSettled(map: SettledMap): void {
  const tmp = `${T3_SETTLED_PATH}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n");
  renameSync(tmp, T3_SETTLED_PATH);
}

/** Remember a settled session. Call BEFORE cleanupSession: it reads the card and voice. */
export function recordSettledSession(sessionId: string, thread: T3DoneThread): void {
  try {
    const card = sessionCard(sessionId);
    const voiceId = loadSessionVoices()[sessionId] ?? null;
    const projects = projectsForSessions([{ sessionId, sdk: true }]);
    const effective = resolveEffectiveVoices([sessionId], projects).get(sessionId)?.voiceId;
    const now = Date.now();
    const map = loadSettledSessions(now);
    map[sessionId] = {
      sessionId,
      threadId: thread.threadId,
      title: thread.title,
      name: card?.name ?? sessionId.slice(0, 12),
      character: effective ? (getCharacter(effective)?.name ?? null) : null,
      project: projects.get(sessionId)?.project ?? null,
      voiceId,
      cleanedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + T3_SETTLED_TTL_MS).toISOString(),
    };
    writeSettled(map);
  } catch (err: any) {
    log("server", `recordSettledSession(${sessionId.slice(0, 12)}) failed: ${err?.message ?? err}`);
  }
}

/**
 * Reaper pass: drop expired entries, and bring back the card of every
 * recorded session whose T3 thread is active again (unsettled). A session
 * that already has a card again (its hooks fired first) just leaves the
 * record. Returns the restored session ids.
 */
export function restoreUnsettledT3Cards(): string[] {
  const restored: string[] = [];
  try {
    const raw = readSettledRaw();
    const map = unexpired(raw, Date.now());
    let changed = Object.keys(map).length !== Object.keys(raw).length;

    const pending: SettledSession[] = [];
    for (const entry of Object.values(map)) {
      if (sessionCard(entry.sessionId)) {
        if (entry.voiceId) restoreSessionVoice(entry.sessionId, entry.voiceId);
        delete map[entry.sessionId];
        changed = true;
      } else {
        pending.push(entry);
      }
    }

    if (pending.length > 0) {
      const active = t3ActiveThreadIds(pending.map((e) => e.threadId));
      for (const entry of pending) {
        if (!active.has(entry.threadId)) continue;
        if (entry.voiceId) restoreSessionVoice(entry.sessionId, entry.voiceId);
        restoreSdkCard(entry.sessionId, entry.name);
        delete map[entry.sessionId];
        changed = true;
        restored.push(entry.sessionId);
        log("server", `T3 thread unsettled: restored card ${entry.sessionId.slice(0, 12)}`);
      }
    }

    if (changed) writeSettled(map);
  } catch (err: any) {
    log("server", `restoreUnsettledT3Cards failed: ${err?.message ?? err}`);
  }
  return restored;
}
