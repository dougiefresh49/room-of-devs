import { log } from "./logger.js";
import { isPidAlive, registryPidBySessionId } from "./session-catalog.js";
import {
  cleanupSession,
  hasQueuedItems,
  isSdkCard,
  listStateSessionIds,
  restoreSdkCard,
  sessionCard,
  sessionStateAgeMs,
  SDK_CARD_TTL_MS,
  siteCardKept,
} from "./state.js";
import { findTranscript } from "./live-tail.js";
import { isProviderSession, providerRowFor, providerRowsLoaded } from "./t3-provider.js";
import { loadSettledSessions, recordSettledSession } from "./t3-settled.js";
import { t3DoneSessionIds, t3UnsettledSessions } from "./t3-thread-state.js";

// Room-card reaper: Terminal.app quit can skip SessionEnd. Two consecutive
// dead-pid passes required; cards younger than 2 min are never reaped (team.sh
// bind can take ~90s). Side-effectful — NOT inside buildSnapshot().
const REAPER_MIN_AGE_MS = 2 * 60_000;
// A phone grant retires the queue file before its audio ends; the card says
// "speaking" until playback finishes. Past this, treat "speaking" as stale.
const SPEAKING_HOLD_MS = 15 * 60_000;
// How long a settled card waits on a live pid for T3 to stop the session
// (SessionEnd queues the settle-time turn). Bounded: a registry row that
// outlives its process can point at a reused pid.
const SETTLE_PID_WAIT_MS = 5 * 60_000;
const settledSince = new Map<string, number>();

/** One reaper pass. `misses` carries the dead-pid strike count between passes. */
export function reapRoomCards(misses: Map<string, number>): void {
  const pids = registryPidBySessionId();
  const allSids = listStateSessionIds();
  // T3 Settle/archive/delete is the explicit "done with this thread" signal
  // sdk sessions never deliver via hooks — read it from T3's own store.
  const t3Done = t3DoneSessionIds(allSids.filter(isSdkCard));
  // T3's settled state, not idle time, decides an unsettled thread's card
  // (#189). Null when T3's store can't be read: the inactivity TTL governs.
  const t3Unsettled = t3UnsettledSessions();
  const reapedSettled = new Set<string>();
  for (const sid of allSids) {
    // A provider thread's card (#224) lives while T3 lists the thread: it has
    // no Claude pid, and it goes when the thread is settled or archived.
    if (isProviderSession(sid)) {
      misses.delete(sid);
      if (!providerRowsLoaded() || providerRowFor(sid) || isSpeaking(sid)) continue;
      log("server", `Reaping provider card ${sid.slice(0, 12)}: thread gone from T3`);
      cleanupSession(sid);
      continue;
    }
    const done = t3Done.get(sid);
    if (done) {
      misses.delete(sid);
      if (!settledSince.has(sid)) settledSince.set(sid, Date.now());
      // Wait for T3 to stop the session: its SessionEnd hook queues the
      // turn that settled the thread, and needs the card to do it.
      const pid = pids.get(sid);
      const waited = Date.now() - settledSince.get(sid)!;
      if (pid != null && isPidAlive(pid) && waited < SETTLE_PID_WAIT_MS) continue;
      // A queued update no longer holds the card (#166): it moves to the
      // Settled tab with the thread and plays from there on a tap.
      if (isSpeaking(sid)) continue;
      if (!recordSettledSession(sid, done)) continue; // retry next pass
      // Re-check after the record write: a playback may have just started.
      // The record can stay; the card goes next pass.
      if (isSpeaking(sid)) continue;
      log("server", `Reaping settled T3 card ${sid.slice(0, 12)}`);
      settledSince.delete(sid);
      cleanupSession(sid);
      reapedSettled.add(sid);
      continue;
    }
    const age = sessionStateAgeMs(sid);
    if (age != null && age < REAPER_MIN_AGE_MS) {
      misses.delete(sid);
      continue;
    }
    if (siteCardKept(sid, age)) {
      misses.delete(sid);
      continue;
    }
    const pid = pids.get(sid);
    const alive = pid != null && isPidAlive(pid);
    if (alive) {
      misses.delete(sid);
      continue;
    }
    // SDK-harness (T3) sessions: dead pid is the app's normal idle teardown,
    // not a closed thread. A thread T3 hasn't settled keeps its card however
    // long it idles (#189); otherwise the card stays until the inactivity TTL.
    if (t3Unsettled?.has(sid) || (isSdkCard(sid) && age != null && age < SDK_CARD_TTL_MS)) {
      misses.delete(sid);
      continue;
    }
    const strikes = (misses.get(sid) ?? 0) + 1;
    misses.set(sid, strikes);
    if (strikes < 2) continue;
    misses.delete(sid);
    log("server", `Reaping stale card ${sid.slice(0, 12)} (pid ${pid ?? "gone"})`);
    cleanupSession(sid);
  }
  if (t3Unsettled) restoreUnsettledThreadCards(t3Unsettled, reapedSettled);
  for (const sid of [...misses.keys()]) {
    if (!listStateSessionIds().includes(sid)) misses.delete(sid);
  }
  for (const sid of [...settledSince.keys()]) {
    if (!t3Done.has(sid)) settledSince.delete(sid);
  }
}

/**
 * Active lists every thread T3 hasn't settled (#189), so give a card back to
 * each one that has none: reaped by the old idle TTL, pruned at a boot, or
 * never raised. Its queued update, if any, raises the card again. Two waits:
 * a card this pass reaped as settled (T3 unsettled it between the two reads;
 * the settled record's restore, #102, brings it back whole), and a thread
 * whose earlier session's Settled record still holds an unheard update (it
 * plays from there, #166; a second card would offer the same turn twice).
 * A session with no transcript never ran a turn, so it gets no card here:
 * one would offer "Play latest" for a message another session already spoke.
 */
function restoreUnsettledThreadCards(
  unsettled: Map<string, { threadId: string; title: string }>,
  reapedSettled: Set<string>,
): void {
  const have = new Set(listStateSessionIds());
  const settledThreads = new Set(Object.values(loadSettledSessions()).map((e) => e.threadId));
  for (const [sid, thread] of unsettled) {
    if (have.has(sid) || reapedSettled.has(sid) || settledThreads.has(thread.threadId)) continue;
    if (!findTranscript(sid)) continue;
    const name = thread.title || sid.slice(0, 12);
    restoreSdkCard(sid, name);
    // A Stop hook can queue its update between the restore's derive and its
    // write; derive again so the hand stays raised. Never over "speaking".
    const shown = sessionCard(sid)?.state;
    if (shown !== "hand_raised" && shown !== "speaking" && hasQueuedItems(sid)) {
      restoreSdkCard(sid, name);
    }
    if (sessionCard(sid)) log("server", `T3 thread not settled: card for ${sid.slice(0, 12)}`);
  }
}

/**
 * A settled card stays while its audio is still playing (a phone grant
 * retires the queue file before its audio ends), so cleanup never pulls the
 * card out from under a playback.
 */
function isSpeaking(sid: string): boolean {
  const age = sessionStateAgeMs(sid);
  return sessionCard(sid)?.state === "speaking" && age != null && age < SPEAKING_HOLD_MS;
}
