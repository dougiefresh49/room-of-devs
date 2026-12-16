/**
 * Live mode for T3 threads on other providers (#224): the transcript tailer's
 * twin, reading T3's turn items instead of a Claude transcript. live-tail.ts
 * owns the reconcile loop and the queue write (mute, length, dedup and
 * live-muted gates); index.ts applies every playback gate to the queue file.
 *
 * Hold-one, stricter than the transcript tailer: a completed agent message
 * speaks only once a NEWER completed agent message in the same turn exists.
 * The turn's last completed agent message is the final, which the provider
 * turn watcher queues (t3-provider-turns.ts) by the same rule; a tool call,
 * or a message that failed or never completed, does not prove the held one
 * wasn't last, so neither releases it. A held message from an earlier turn
 * is dropped, never spoken.
 */
import { log } from "./logger.js";
import { clearLiveSession, updateLiveEntry, type LiveMap } from "./live-mode.js";
import { providerRowFor, providerThreadIdOf } from "./t3-provider.js";
import { t3TurnItemsAfter, type T3LiveItem } from "./t3-thread-state.js";

const SILENCE_AUTO_OFF_MS = 30 * 60 * 1000;
const MAX_TEXT = 20_000;
/** Items read per tick; the next tick carries on from the cursor. */
const BATCH = 200;
const TOOL_TYPES = new Set([
  "dynamic_tool",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "todo_list",
  "subagent",
]);

export type LiveEmit = (sessionId: string, text: string, title: string) => void;

interface ProviderTailer {
  threadId: string;
  /** Ordinal of the last item handled. */
  cursor: number;
  held: { text: string; turn: number } | null;
  toolCount: number;
  lastGrowthAt: number;
  lastLabel: string | null;
  lastLabelAt: number;
}

const tailers = new Map<string, ProviderTailer>();

const turnOf = (ordinal: number): number => Math.floor(ordinal / 1_000_000);

function isOwnerMessage(item: T3LiveItem): boolean {
  return (
    item.type === "user_message" && ((item.createdBy ?? "user") === "user" || item.source === "mcp")
  );
}

function recordActivity(sessionId: string, t: ProviderTailer, label: string): void {
  const now = Date.now();
  if (label === t.lastLabel && now - t.lastLabelAt < 2000) return;
  t.lastLabel = label;
  t.lastLabelAt = now;
  updateLiveEntry(sessionId, { lastActivity: { label, at: new Date(now).toISOString() } });
}

function start(sessionId: string, threadId: string): ProviderTailer | null {
  // Start from the end: history never speaks.
  const newest = t3TurnItemsAfter(threadId, -1, 1, 1);
  if (!newest) return null;
  const t: ProviderTailer = {
    threadId,
    cursor: newest[0]?.ordinal ?? 0,
    held: null,
    toolCount: 0,
    lastGrowthAt: Date.now(),
    lastLabel: null,
    lastLabelAt: 0,
  };
  tailers.set(sessionId, t);
  log("live", `provider tailer started for ${sessionId.slice(0, 12)} at ${t.cursor}`);
  return t;
}

function drain(
  sessionId: string,
  t: ProviderTailer,
  title: string,
  active: boolean,
  emit: LiveEmit,
): void {
  const items = t3TurnItemsAfter(t.threadId, t.cursor, MAX_TEXT, BATCH);
  if (!items || items.length === 0) return;
  const startCursor = t.cursor;
  for (const item of items) {
    // A message still streaming isn't done: pick it up again next tick. Once
    // the thread has stopped it never will be, so step past it.
    if (item.status === "running" && item.type === "assistant_message" && active) break;
    const turn = turnOf(item.ordinal);
    // A held message from an earlier turn was that turn's final.
    if (t.held && t.held.turn !== turn) t.held = null;
    if (isOwnerMessage(item)) {
      t.held = null;
      t.toolCount = 0;
      updateLiveEntry(sessionId, {
        toolCount: 0,
        turnStartedAt: item.at ?? new Date().toISOString(),
        lastActivity: null,
      });
    } else if (
      item.type === "assistant_message" &&
      item.status === "completed" &&
      item.text.trim()
    ) {
      updateLiveEntry(sessionId, { lastEmitAt: new Date().toISOString() });
      if (t.held) emit(sessionId, t.held.text, title);
      t.held = { text: item.text.trim(), turn };
    } else if (item.type === "reasoning") {
      recordActivity(sessionId, t, "thinking…");
    } else if (TOOL_TYPES.has(item.type)) {
      // Counted when first seen; T3 leaves some tools running for good, so
      // waiting for them to settle could stall the tailer.
      t.toolCount++;
      updateLiveEntry(sessionId, { toolCount: t.toolCount });
      recordActivity(sessionId, t, item.label || item.type);
    }
    t.cursor = item.ordinal;
  }
  // Only real progress holds off the 30-minute auto-off.
  if (t.cursor !== startCursor) t.lastGrowthAt = Date.now();
}

/**
 * One reconcile beat for provider sessions, called from live-tail.ts's loop.
 */
export function reconcileProviderLive(live: LiveMap, emit: LiveEmit): void {
  for (const [sessionId, entry] of Object.entries(live)) {
    const threadId = providerThreadIdOf(sessionId);
    if (!entry?.on || !threadId || tailers.has(sessionId)) continue;
    start(sessionId, threadId);
  }
  for (const [sessionId, t] of [...tailers]) {
    if (!live[sessionId]?.on) {
      tailers.delete(sessionId);
      continue;
    }
    const row = providerRowFor(sessionId);
    if (!row) {
      log("live", `provider thread gone — ending live for ${sessionId.slice(0, 12)}`);
      tailers.delete(sessionId);
      clearLiveSession(sessionId);
      continue;
    }
    drain(sessionId, t, row.title || "T3 thread", row.active, emit);
    if (Date.now() - t.lastGrowthAt > SILENCE_AUTO_OFF_MS) {
      log("live", `30 min silence — auto-ending live for ${sessionId.slice(0, 12)}`);
      tailers.delete(sessionId);
      clearLiveSession(sessionId);
    }
  }
}

export function stopProviderTailers(): void {
  tailers.clear();
}
