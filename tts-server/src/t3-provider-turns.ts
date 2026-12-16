/**
 * The Stop and UserPromptSubmit hooks for T3 threads on other providers
 * (codex, antigravity, cursor), which fire no Claude Code hooks (#224). Runs
 * on each provider poll and reads T3's store:
 *
 * - a new owner message → the card is working, its raised hand cleared
 *   (UserPromptSubmit: signal.ts prompt-submitted);
 * - the thread went quiet with a newer completed agent message → that
 *   message is queued and the hand raised (Stop: ingest.ts), through the same
 *   dedup claim, supersede, mute check and queue file.
 *
 * Where each thread stands is kept in t3_provider_turns.json, so a turn that
 * finishes while the daemon is down still speaks after boot (a Claude Stop
 * hook queues without the daemon too). A thread seen for the first time only
 * seeds, so history never speaks. Delegated child runs stay silent: their
 * parent reports them, as with Claude subagents.
 *
 * Credit: one queue item per finished turn at most. The position advances
 * before the queue write; the turn dedup hash refuses a text already queued
 * as a final; and a text the live tailer already spoke (its last live hash)
 * is never queued again as the final.
 */
import { spawn } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { QUEUE_DIR, TTS_DIR, loadMutedSessions } from "./config.js";
import { log } from "./logger.js";
import { supersedePendingQueue } from "./queue-supersede.js";
import { purgeSessionQueue, setSessionState } from "./state.js";
import { providerCardId } from "./t3-provider.js";
import { t3TurnHeads, type T3ProviderThread } from "./t3-thread-state.js";
import { isDuplicate } from "./turn-dedup.js";

/** Same per-message cap as /thread; truncateForTTS caps what is spoken. */
const MAX_TURN_TEXT = 20_000;

interface Seen {
  /** Newest owner message already acted on. */
  ownerOrdinal: number;
  /** Newest agent message already queued (or seeded past). */
  agentOrdinal: number;
}

const SEEN_PATH = join(TTS_DIR, "t3_provider_turns.json");
let seen: Map<string, Seen> | null = null;

function loadSeen(): Map<string, Seen> {
  if (seen) return seen;
  seen = new Map();
  try {
    if (existsSync(SEEN_PATH)) {
      const raw = JSON.parse(readFileSync(SEEN_PATH, "utf-8")) as Record<string, Seen>;
      for (const [id, s] of Object.entries(raw)) {
        if (Number.isFinite(s?.ownerOrdinal) && Number.isFinite(s?.agentOrdinal)) seen.set(id, s);
      }
    }
  } catch (err: any) {
    log("t3-turns", `t3_provider_turns.json unreadable, reseeding: ${err?.message ?? err}`);
  }
  return seen;
}

function saveSeen(map: Map<string, Seen>): void {
  try {
    const tmp = `${SEEN_PATH}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(map)));
    renameSync(tmp, SEEN_PATH);
  } catch (err: any) {
    log("t3-turns", `t3_provider_turns.json write failed: ${err?.message ?? err}`);
  }
}

/** Agent messages this daemon queued as finals, newest last, per thread. */
const queuedFinals = new Map<string, number[]>();
const QUEUED_FINALS_KEPT = 16;

/** True when the watcher queued this agent message as a turn's final; live
 *  mode never speaks it (a turn that paused, then carried on). A tailer
 *  starts at the newest item, so it never holds anything from before boot. */
export function providerFinalQueued(threadId: string, ordinal: number): boolean {
  return queuedFinals.get(threadId)?.includes(ordinal) ?? false;
}

/** True when live mode's last spoken intermediate for the session is this text. */
function spokenLive(shortSession: string, text: string): boolean {
  try {
    const p = join(TTS_DIR, `.last_live_hash_${shortSession}`);
    if (!existsSync(p)) return false;
    return readFileSync(p, "utf-8").trim() === createHash("md5").update(text).digest("hex");
  } catch {
    return false;
  }
}

const turnOf = (ordinal: number): number => Math.floor(ordinal / 1_000_000);

/** `rows` are the threads with a visible provider card (see state-watch). */
export function watchProviderTurns(rows: T3ProviderThread[]): void {
  const seen = loadSeen();
  let dirty = false;
  const live = rows.filter((r) => !r.delegated);
  for (const id of [...seen.keys()]) {
    if (!live.some((r) => r.threadId === id)) {
      seen.delete(id);
      dirty = true;
    }
  }
  if (live.length === 0) {
    if (dirty) saveSeen(seen);
    return;
  }
  const heads = t3TurnHeads(
    live.map((r) => r.threadId),
    MAX_TURN_TEXT,
  );
  if (!heads) return;
  for (const row of live) {
    const head = heads.get(row.threadId);
    if (!head) continue;
    const prev = seen.get(row.threadId);
    if (!prev) {
      seen.set(row.threadId, { ownerOrdinal: head.ownerOrdinal, agentOrdinal: head.agentOrdinal });
      dirty = true;
      continue;
    }
    const sessionId = providerCardId(row.threadId);
    const name = row.title || row.threadId.slice(0, 12);
    if (head.ownerOrdinal > prev.ownerOrdinal) {
      prev.ownerOrdinal = head.ownerOrdinal;
      dirty = true;
      // A new prompt supersedes the update waiting for a grant.
      const purged = purgeSessionQueue(sessionId);
      if (purged) log("t3-turns", `Prompt on ${sessionId.slice(0, 12)}: purged ${purged} queued`);
      setSessionState(sessionId, "working", { name });
    }
    // The turn's final: T3 says the thread stopped, nothing in its newest
    // turn is still streaming, and its newest completed agent message belongs
    // to the newest owner turn (or later).
    if (
      !row.active &&
      head.running === 0 &&
      head.agentOrdinal > prev.agentOrdinal &&
      turnOf(head.agentOrdinal) >= turnOf(head.ownerOrdinal)
    ) {
      prev.agentOrdinal = head.agentOrdinal;
      saveSeen(seen);
      const finals = queuedFinals.get(row.threadId) ?? [];
      finals.push(head.agentOrdinal);
      queuedFinals.set(row.threadId, finals.slice(-QUEUED_FINALS_KEPT));
      dirty = false;
      queueFinal(sessionId, name, head.agentText.trim());
    }
  }
  if (dirty) saveSeen(seen);
}

function queueFinal(sessionId: string, title: string, text: string): void {
  const shortSession = sessionId.slice(0, 12);
  if (!text) return;
  if (spokenLive(shortSession, text)) {
    log("t3-turns", `Final for ${shortSession} already spoken live: skipping`);
    return;
  }
  if (isDuplicate(text, shortSession)) {
    log("t3-turns", `Duplicate final for ${shortSession}: skipping`);
    return;
  }
  const now = Date.now();
  const filename = `${Math.floor(now / 1000)}-${String(now % 1000).padStart(3, "0")}-cc-${shortSession}.json`;
  const filepath = join(QUEUE_DIR, filename);
  try {
    mkdirSync(QUEUE_DIR, { recursive: true });
    supersedePendingQueue(shortSession, sessionId, false);
    const data = {
      text,
      conversation_id: sessionId,
      generation_id: "",
      model: "t3-provider",
      timestamp: String(Math.floor(now / 1000)),
      thread_title: title,
      spoken: false,
      source: "claude-code",
    };
    const tmp = `${filepath}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, filepath);
    log("t3-turns", `Queued: ${filename} (${text.length} chars)`);
  } catch (err: any) {
    log("t3-turns", `queue write failed for ${shortSession}: ${err?.message ?? err}`);
    return;
  }
  // Mute check before the hand goes up, as ingest does.
  if (loadMutedSessions().includes(sessionId)) setSessionState(sessionId, "idle", { name: title });
  else setSessionState(sessionId, "hand_raised", { name: title });
  const notify = join(TTS_DIR, "scripts", "notify_queued.sh");
  if (existsSync(notify)) {
    try {
      spawn("bash", [notify, filepath], { stdio: "ignore", detached: true }).unref();
    } catch {
      /* the chime is best-effort */
    }
  }
}
