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
 * The first sight of a thread (daemon boot, a new card) only seeds, so
 * history never speaks. Delegated child runs stay silent: their parent
 * reports them, as with Claude subagents. Credit: one queue item per
 * finished turn at most, and the turn dedup hash (shared with live mode's
 * hold-one rule) refuses a text already queued for the session.
 */
import { spawn } from "child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "fs";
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

const seen = new Map<string, Seen>();

const turnOf = (ordinal: number): number => Math.floor(ordinal / 1_000_000);

export function watchProviderTurns(rows: T3ProviderThread[]): void {
  const live = rows.filter((r) => !r.delegated);
  for (const id of [...seen.keys()]) {
    if (!live.some((r) => r.threadId === id)) seen.delete(id);
  }
  if (live.length === 0) return;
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
      continue;
    }
    const sessionId = providerCardId(row.threadId);
    const name = row.title || row.threadId.slice(0, 12);
    if (head.ownerOrdinal > prev.ownerOrdinal) {
      prev.ownerOrdinal = head.ownerOrdinal;
      // A new prompt supersedes the update waiting for a grant.
      const purged = purgeSessionQueue(sessionId);
      if (purged) log("t3-turns", `Prompt on ${sessionId.slice(0, 12)}: purged ${purged} queued`);
      setSessionState(sessionId, "working", { name });
    }
    // The turn's final: T3 says the thread stopped, and its newest agent
    // message belongs to the newest owner turn (or later).
    if (
      !row.active &&
      head.agentOrdinal > prev.agentOrdinal &&
      turnOf(head.agentOrdinal) >= turnOf(head.ownerOrdinal)
    ) {
      prev.agentOrdinal = head.agentOrdinal;
      queueFinal(sessionId, name, head.agentText.trim());
    }
  }
}

function queueFinal(sessionId: string, title: string, text: string): void {
  const shortSession = sessionId.slice(0, 12);
  if (!text) return;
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
