import { watch } from "chokidar";
import { readFileSync, readdirSync, renameSync, existsSync, mkdirSync } from "fs";
import { basename, join } from "path";
import {
  QUEUE_DIR,
  PLAYED_DIR,
  FAILED_DIR,
  loadConfig,
  effectivePlaybackMode,
  loadEnv,
  loadMutedSessions,
  lookupSessionName,
  SESSIONS_DIR,
} from "./config.js";
import { processWithGemini, fallbackClean } from "./gemini.js";
import { streamTTS, streamTTSWithTimestamps, resolveVoiceId } from "./elevenlabs.js";
import { getCharacter } from "./dynamic-response.js";
import {
  claimProcessing,
  clearProcessing,
  waitForLock,
  releaseLock,
  type LockToken,
} from "./playback-locks.js";
import { stopCurrent } from "./player-process.js";
import { playStreamBuffer, awaitPendingDrain } from "./stream-playback.js";
import { activePhoneGrantId, isUnexpiredPhoneGrant, type PlaybackContext } from "./now-playing.js";
import type { ReplayMeta } from "./replay-store.js";
import { isSdkCard, seedStateOnStartup } from "./state.js";
import { t3DoneSessionIds } from "./t3-thread-state.js";
import { reconcileSessionLineage } from "./session-lineage.js";
import { isLiveSession, isLiveMuted } from "./live-mode.js";
import { isSiteSessionId } from "./site-id.js";
import { startLiveTail, stopLiveTail } from "./live-tail.js";
import { maybeFireDeferredAnnounce } from "./announce.js";
import { startHid, stopHid } from "./hid-device.js";
import { startPanelWs, stopPanelWs } from "./panel-ws.js";
import { startMobileHttp, stopMobileHttp } from "./mobile-http.js";
import { startDnd, stopDnd } from "./dnd.js";
import { startInterpreter, stopInterpreter } from "./interpreter/service.js";
import { reapRoomCards } from "./reaper.js";
import { restoreUnsettledT3Cards, settledEntry, settledVoiceId } from "./t3-settled.js";
import {
  rotateLogIfLarge,
  runStartupRetention,
  runPeriodicMaintenance,
  ageOutQueue,
} from "./maintenance.js";
import { emitNotice } from "./services/commands.js";
import { bumpSnapshot } from "./state-watch.js";
import { log } from "./logger.js";
import { startArchiveDrain } from "./replay-archive.js";
import { startT3BearerRenewal, stopT3BearerRenewal } from "./t3-bearer-renew.js";

loadEnv();

interface QueueItem {
  text: string;
  conversation_id?: string;
  source?: string;
  thread_title?: string;
  /** Site items (#204): opt in to the Gemini character rewrite. */
  rewrite?: boolean;
  timestamp?: string;
}

function parseQueueFile(path: string): QueueItem | null {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    log("server", `Failed to parse: ${path}`);
    return null;
  }
}

// Cap raw input to Gemini — spoken output is capped at ~4,800 chars anyway,
// so anything beyond a few multiples of that is wasted input billing.
const GEMINI_INPUT_CAP = 16_000;

// Per-request limit: eleven_v3 5,000 chars, eleven_v4 10,000 (verified against
// elevenlabs.io/docs/overview/models on 2026-07-06 and 2026-10-02). The cap is
// a spend cap, not the API limit: 4,800 leaves margin on v3 and stays put on v4.
const TTS_CHAR_CAP = 4800;
// When Gemini failed, the fallback cleaner output is rougher — cap it much
// lower so a hiccup doesn't bill 4,800 chars of near-raw markdown (C3).
const FALLBACK_CHAR_CAP = 1200;

function truncateForTTS(text: string, limit = TTS_CHAR_CAP): string {
  if (text.length <= limit) return text;
  const sentences = text.split(/(?<=[.!?])\s+/);
  let result = "";
  for (const s of sentences) {
    if (result.length + s.length + 1 > limit) break;
    result = result ? result + " " + s : s;
  }
  return result || text.slice(0, limit);
}

// Is a NEWER live-cc item for the same session already queued? Older
// intermediates are stale narration — skipping them saves the synthesis call.
function hasNewerLiveItem(name: string, sessionId: string): boolean {
  const suffix = `-cc-${sessionId.slice(0, 12)}.json`;
  try {
    return readdirSync(QUEUE_DIR).some((f) => {
      if (!f.endsWith(suffix) || f <= name) return false;
      const item = parseQueueFile(join(QUEUE_DIR, f));
      return item?.source === "live-cc";
    });
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A settled T3 thread (#166): recorded by the reaper, or reported done by
 * T3's own store before the reaper records it (the turn that settled it).
 */
function isSettledThread(sessionId: string): boolean {
  if (settledEntry(sessionId)) return true;
  return isSdkCard(sessionId) && t3DoneSessionIds([sessionId]).has(sessionId);
}

async function processQueueFile(filePath: string, auto = false): Promise<void> {
  const name = basename(filePath);

  if (!claimProcessing(name)) {
    log("server", `Already claimed by another process: ${name} — skip`);
    return;
  }

  // Set once this item holds the stream lock. Early returns before that
  // release with null, which only clears an orphaned lock, never a holder's.
  let lock: LockToken | null = null;
  try {
    const item = parseQueueFile(filePath);
    if (!item?.text) {
      log("server", `Empty or invalid: ${name}`);
      moveToFailed(filePath);
      return;
    }

    const config = loadConfig();
    const sessionId = item.conversation_id;
    const isIntermediate = item.source === "live-cc";
    // Live sessions auto-deliver everything to the phone — final responses
    // included — regardless of playback mode (the owner opted in explicitly).
    // Live-muted sessions fall back to announce/hand-raise (not auto-stream).
    const liveSession = !!sessionId && isLiveSession(sessionId) && !isLiveMuted(sessionId);

    // Intermediates are retired (not parked) when live ended/muted or a newer
    // clip supersedes them — handled BEFORE the playback-mode gate so a stale
    // live-cc file never lingers in queue/ (where it would derive a phantom
    // hand-raise) under announce/off modes.
    if (isIntermediate) {
      // Live toggled off/muted after enqueue — retire without spending a cent.
      if (!liveSession) {
        log("server", `live off — dropping intermediate ${name}`);
        moveToPlayed(filePath);
        return;
      }
      if (sessionId && hasNewerLiveItem(name, sessionId)) {
        log("server", `stale intermediate (newer live clip queued): ${name}`);
        moveToPlayed(filePath);
        return;
      }
    }

    // Playback mode gates the watcher's auto-play only — manual plays
    // ("once" mode via Play Latest / menu clicks) always go through. The item
    // stays in queue/ so it can be played manually later.
    // A settled T3 thread never plays on its own (#166): its update waits
    // in queue/ for a tap on the phone's Settled tab, which grants it. T3's
    // own store covers the turn that settled it, queued before the reaper
    // records the thread.
    if (auto && sessionId && isSettledThread(sessionId)) {
      if (isIntermediate) {
        log("server", `settled thread — dropping intermediate ${name}`);
        moveToPlayed(filePath);
        return;
      }
      log("server", `settled thread — leaving ${name} queued for a tap`);
      return;
    }

    if (auto && !liveSession) {
      const mode = effectivePlaybackMode();
      if (mode !== "auto") {
        log("server", `queued without auto-play (mode=${mode}): ${name}`);
        return;
      }
    }

    if (sessionId) {
      const muted = loadMutedSessions();
      if (muted.includes(sessionId)) {
        log("server", `Session ${sessionId} muted — skip auto-play`);
        return;
      }
    }

    // Live clips stream to the phone back-to-back; the previous clip's
    // playback window must close before the next stamp, or the client would
    // cut it off mid-word. Wait BEFORE taking the stream lock so an idle wait
    // never blocks Mac playback for other sessions.
    if (liveSession) {
      const t0 = Date.now();
      while (isUnexpiredPhoneGrant() && Date.now() - t0 < 90_000) {
        await sleep(1000);
      }
    }

    lock = await waitForLock();

    // The user may have ended live during the waits above — re-read the flag
    // before anything billable. Stale intermediates retire free; a final for
    // a session that left live reverts to normal playback-mode gating.
    const stillLive = !!sessionId && isLiveSession(sessionId);
    if (isIntermediate && !stillLive) {
      log("server", `live ended mid-wait — dropping intermediate ${name}`);
      moveToPlayed(filePath);
      return;
    }
    if (liveSession && !stillLive && auto && effectivePlaybackMode() !== "auto") {
      log("server", `live ended mid-wait — leaving ${name} queued for grant`);
      return;
    }
    if (stillLive) {
      if (isUnexpiredPhoneGrant()) {
        if (isIntermediate) {
          log("server", `phone window never closed — dropping intermediate ${name}`);
          moveToPlayed(filePath);
        } else {
          log("server", `phone window never closed — leaving final queued: ${name}`);
        }
        return;
      }
      // Fresh staleness check after the waits — newer clips may have landed.
      if (isIntermediate && sessionId && hasNewerLiveItem(name, sessionId)) {
        log("server", `stale after window wait: ${name}`);
        moveToPlayed(filePath);
        return;
      }
    }

    // The file may have been processed and moved while we waited on the lock.
    if (!existsSync(filePath)) {
      log("server", `Queue file gone after lock wait: ${name} — skip`);
      return;
    }

    // T3 may have settled the thread while this item waited on the lock.
    if (auto && sessionId && isSettledThread(sessionId)) {
      if (isIntermediate) {
        log("server", `settled during lock wait — dropping intermediate ${name}`);
        moveToPlayed(filePath);
        return;
      }
      log("server", `settled during lock wait — leaving ${name} queued for a tap`);
      return;
    }

    // Admission re-check for grants, post-lock but pre-Gemini: a phone grant
    // releases the stream lock right after saving (its playback window is the
    // phone's, not the Mac's), so a grant that queued up behind it must not
    // sail into synthesis while that window is still open.
    if (process.env.CR_GRANTED === "1") {
      const activeGrant = activePhoneGrantId();
      if (activeGrant && activeGrant !== name) {
        log("server", `Phone grant ${activeGrant} window open — leaving ${name} queued`);
        return;
      }
    }

    // Queued-before-mute race: live-cc items must not synthesize if live
    // ended or was muted after enqueue (closes the flip-race window).
    if (isIntermediate && (!sessionId || !isLiveSession(sessionId) || isLiveMuted(sessionId))) {
      log("server", `live muted/off — dropping intermediate ${name}`);
      moveToPlayed(filePath);
      return;
    }

    // A settled card's cleanup erased its voice binding; the record kept it.
    const voiceId = (sessionId && settledVoiceId(sessionId)) || resolveVoiceId(sessionId);
    if (!voiceId) {
      log("server", "No voice ID configured — skip");
      moveToFailed(filePath);
      return;
    }

    const character = getCharacter(voiceId);
    const characterCtx = character
      ? {
          name: character.name,
          personality: character.personality,
          speechStyle: character.speechStyle,
        }
      : null;

    const rawText = item.text.slice(0, GEMINI_INPUT_CAP);

    // A site's text is read as written (#204) unless it asked for the rewrite.
    // That covers a chat "Generate" on a site message (source "say") too.
    const verbatim = isSiteSessionId(sessionId) && item.rewrite !== true;
    const geminiResult = verbatim
      ? null
      : await processWithGemini(rawText, config.gemini_model, characterCtx);
    let processed = geminiResult?.text ?? fallbackClean(rawText);

    if (!processed.trim()) {
      log("server", `No speakable text after processing: ${name}`);
      moveToPlayed(filePath);
      return;
    }

    // Intermediates are narration, not essays — cap them well below a full
    // response so a chatty turn can't bill 4,800 chars per progress beat.
    const cap = isIntermediate
      ? Math.min(1000, geminiResult ? TTS_CHAR_CAP : FALLBACK_CHAR_CAP)
      : // A site's own words (#204, owner yes 2026-12-14) get the full cap;
        // the low one is for rough fallback cleanups of agent markdown.
        geminiResult || verbatim
        ? TTS_CHAR_CAP
        : FALLBACK_CHAR_CAP;
    processed = truncateForTTS(processed, cap);

    log("server", `Character: ${character?.name ?? "default"}, voice: ${voiceId}`);

    const replayMeta: ReplayMeta = {
      source: "queue",
      ...(isIntermediate ? { kind: "live" as const } : {}),
      sessionId: sessionId,
      sessionName: item.thread_title || lookupSessionName(sessionId || "") || undefined,
      character: character?.name,
      ...(geminiResult?.title ? { title: geminiResult.title } : {}),
      textPreview: processed.slice(0, 120),
      spokenText: processed,
      rawText: item.text.slice(0, 4000),
      timestamp: new Date().toISOString(),
    };

    // CC items are session-bound (drive hand-raise / speaking state); Cursor
    // and manual enqueues have no session and stay room-level "meta".
    const ctx: PlaybackContext = sessionId ? { sessionId } : "meta";

    // Grant-to-phone: same synthesis stream, sink "none" (buffer → replay only).
    // CR_OUTPUT is set by dispatchPanelAction → grant_floor.sh → play_node.sh.
    // Live sessions always stream to the phone — that's the whole feature.
    // (stillLive, not the pre-wait value: routing follows the current flag.)
    const sink =
      process.env.CR_OUTPUT === "phone" || stillLive ? ("none" as const) : ("ffplay" as const);

    // Phone sink retires the queue item as soon as the replay is durably
    // saved — a crash during the playback-window wait must not leave the
    // already-billed item re-buyable in queue/.
    // It also frees the stream lock there: the phone's playback window is not
    // the Mac's, so Mac clips may take the lock during it (#148).
    const onPersisted =
      sink === "none"
        ? () => {
            moveToPlayed(filePath);
            releaseLock(lock);
          }
        : undefined;

    // Granted readout: prefer the with-timestamps stream (same cost, free
    // word-level alignment for karaoke captions); fall back to plain streaming
    // if the endpoint/SDK call fails.
    let code: number;
    const timestamped = await streamTTSWithTimestamps(processed, { voiceId });
    if (timestamped) {
      log("server", `Playing+captions: ${name} (${processed.length} chars)`);
      code = await playStreamBuffer(
        timestamped,
        filePath,
        ctx,
        replayMeta,
        timestamped.getWords,
        sink,
        onPersisted,
      );
    } else {
      const stream = await streamTTS(processed, { voiceId });
      if (!stream) {
        log("server", `Stream failed for ${name}`);
        moveToFailed(filePath);
        return;
      }
      log("server", `Playing: ${name} (${processed.length} chars, no captions)`);
      code = await playStreamBuffer(
        stream,
        filePath,
        ctx,
        replayMeta,
        undefined,
        sink,
        onPersisted,
      );
    }
    // TTS succeeded and credits are spent — move to played regardless of
    // exit code. A stopped playback shouldn't leave the item re-buyable;
    // the audio is already saved in replay/.
    if (code !== 0) {
      log("server", `Playback exited ${code} for ${name} (stopped?)`);
    }
    // Phone sink already moved it via onPersisted — if the item is still in
    // queue/ after a phone-sink failure, no durable audio was saved: failed/,
    // not played/ (either way it's never re-buyable — credits are spent).
    if (existsSync(filePath)) {
      if (sink === "none" && code !== 0) moveToFailed(filePath);
      else moveToPlayed(filePath);
    }
  } catch (err: any) {
    log("server", `Error processing ${name}: ${err.message}`);
    if (existsSync(filePath)) moveToFailed(filePath);
  } finally {
    clearProcessing(name);
    releaseLock(lock);
  }
}

function moveToPlayed(filePath: string): void {
  try {
    mkdirSync(PLAYED_DIR, { recursive: true });
    renameSync(filePath, join(PLAYED_DIR, basename(filePath)));
    log("server", `Moved to played: ${basename(filePath)}`);
  } catch (err: any) {
    log("server", `Move failed: ${err.message}`);
  }
}

// Genuine failures (bad JSON, no voice, stream/TTS failure) go to failed/
// instead of lingering in queue/ forever, inflating the menu queue count.
function moveToFailed(filePath: string): void {
  try {
    mkdirSync(FAILED_DIR, { recursive: true });
    renameSync(filePath, join(FAILED_DIR, basename(filePath)));
    log("server", `Moved to failed: ${basename(filePath)}`);
    emitNotice("A message failed to synthesize — check the failed badge");
    bumpSnapshot();
  } catch (err: any) {
    log("server", `Move to failed failed: ${err.message}`);
  }
}

const queue: string[] = [];
let processing = false;

async function drainQueue(): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (existsSync(next)) {
        await processQueueFile(next, true);
      }
    }
  } finally {
    processing = false;
  }
  // Lost-wakeup guard: an add() that landed between the while-exit and
  // `processing = false` saw processing===true and returned — recheck.
  if (queue.length > 0) return drainQueue();
  // Floor is settling and the drain is empty — fire any deferred announce
  // (validates hands against live state; no-op if the lock is still held).
  await maybeFireDeferredAnnounce();
}

const command = process.argv[2];

if (command === "stop") {
  stopCurrent();
  log("server", "Stopped playback");
  process.exit(0);
}

if (command === "once") {
  const file = process.argv[3];
  if (!file || !existsSync(file)) {
    console.error("Usage: tsx src/index.ts once <queue-file>");
    process.exit(1);
  }
  await processQueueFile(file);
  // Early-stop handoff leaves a detached stream drain running — the complete
  // replay file only exists once it finishes. Never exit before it does.
  await awaitPendingDrain();
  // Grant / manual play settled — same deferred-announce check as the daemon
  // drain, so a hand that deferred while this item played gets its nudge. During
  // a multi-item drain (grant_floor.sh), CR_SUPPRESS_DEFERRED is set on every
  // item but the last so the nudge doesn't fire between still-queued grant items.
  if (!process.env.CR_SUPPRESS_DEFERRED) {
    await maybeFireDeferredAnnounce();
  }
  process.exit(0);
}

mkdirSync(QUEUE_DIR, { recursive: true });
mkdirSync(PLAYED_DIR, { recursive: true });

// Housekeeping before the first log line / any queue work: rotate an
// oversized hook.log and enforce played/ + failed/ retention (drifted to 9x
// the cap when only ingest-triggered cleanup ran).
rotateLogIfLarge();
runStartupRetention();

// Migrate sessionId-keyed state for any /clear that rotated an id while the
// daemon was down — MUST run before seedStateOnStartup, which would otherwise
// prune the rotated session's card (and strand its voice binding) as dead.
reconcileSessionLineage();

// Reconcile per-session room state against ~/.claude/sessions so the menu/LEDs
// reflect live sessions immediately, not an empty room until each fires a hook.
seedStateOnStartup();

// Only after lineage + seeding: queue items whose state hasn't been migrated
// or reseeded yet would otherwise read as orphans and get swept (issue #77).
ageOutQueue();

log("server", `Starting — watching ${QUEUE_DIR}`);
console.log(`tts-server watching: ${QUEUE_DIR}`);

// Arcade encoder input (hid.ts) — inert unless arcade_enabled. Failure-isolated
// by construction: a HID fault logs and drops, it never takes down playback.
if (loadConfig().arcade_enabled) startHid();

// Agent panel WebSocket (panel-ws.ts) — inert unless panel_port > 0.
if (loadConfig().panel_port > 0) startPanelWs();

// LAN mobile room HTTP (mobile-http.ts) — inert unless mobile_port > 0.
if (loadConfig().mobile_port > 0) startMobileHttp();

// Experimental meeting auto-hold — inert unless dnd_auto.
if (loadConfig().dnd_auto) startDnd();

// Live-mode transcript tailer — no-op while live_sessions.json is empty.
startLiveTail();

// Replay archive (#127): move spooled Mikey/Donnie clips to the external drive.
startArchiveDrain();

// Conversational interpreter (Stage 1) — PTT intent file watcher.
if (loadConfig().interpreter_enabled) startInterpreter();

// Room-card reaper (reaper.ts), plus the periodic housekeeping.
const REAPER_MS = 60_000;
const reaperMisses = new Map<string, number>();
const reaperTimer = setInterval(() => {
  try {
    runPeriodicMaintenance();
    reapRoomCards(reaperMisses);
  } catch (err: any) {
    log("server", `reaper error: ${err?.message ?? err}`);
  }
}, REAPER_MS);
reaperTimer.unref?.();

// Unsettling a T3 thread brings its card back (#102). Its own short cadence
// so the avatar returns within seconds; a no-op while nothing is recorded.
const RESTORE_MS = 10_000;
const restoreTimer = setInterval(() => {
  try {
    restoreUnsettledT3Cards();
  } catch (err: any) {
    log("server", `restore error: ${err?.message ?? err}`);
  }
}, RESTORE_MS);
restoreTimer.unref?.();

// Renews the T3 reply bearer under 7 days from expiry (#183, AGENTS.md
// "Standing sign-offs"); notifies when renewal fails.
startT3BearerRenewal();

const watcher = watch(QUEUE_DIR, {
  ignoreInitial: true,
});

watcher.on("add", (path) => {
  if (!path.endsWith(".json")) return;
  if (queue.includes(path)) return; // startup-recovery overlap
  log("server", `New queue file: ${basename(path)}`);
  queue.push(path);
  drainQueue();
});

// Startup queue recovery. ignoreInitial:true + an empty in-memory queue meant
// anything queued while the daemon was down (or orphaned by a crash) stranded
// in queue/ forever (7 observed during the refactor audit). Admit leftovers
// through the SAME path as watcher adds so every guard applies unchanged:
// claimProcessing (stale markers from dead pids are reclaimed), playback-mode
// gating (announce mode leaves them queued as raised hands), mute, live-mode
// gates, and the stream lock.
//
// Watermark: this runs on chokidar's `ready` (initial scan complete). Files
// present at ready-time are ignored by the watcher and picked up here; files
// created after ready fire `add`; the queue.includes() dedupe above covers
// any overlap. Nothing is missed, nothing admitted twice.
watcher.on("ready", () => {
  try {
    const stranded = readdirSync(QUEUE_DIR)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => join(QUEUE_DIR, f))
      .filter((p) => !queue.includes(p));
    if (stranded.length === 0) return;
    log("server", `Startup recovery: admitting ${stranded.length} leftover queue file(s)`);
    queue.push(...stranded);
    drainQueue();
  } catch (err: any) {
    log("server", `Startup recovery scan failed: ${err?.message ?? err}`);
  }
});

// Watch the Claude Code session registry for in-place sessionId rotations
// (/clear keeps the pid file, swaps the id). Registry files also churn on
// every busy/idle flip, so debounce; reconcile itself no-ops when nothing
// rotated.
let lineageTimer: ReturnType<typeof setTimeout> | null = null;
const sessionsWatcher = watch(SESSIONS_DIR, { ignoreInitial: true, depth: 0 });
for (const evt of ["add", "change", "unlink"] as const) {
  sessionsWatcher.on(evt, (path: string) => {
    if (!path.endsWith(".json")) return;
    if (lineageTimer) clearTimeout(lineageTimer);
    lineageTimer = setTimeout(() => {
      lineageTimer = null;
      reconcileSessionLineage();
    }, 500);
  });
}

process.on("SIGTERM", () => {
  log("server", "SIGTERM — shutting down");
  clearInterval(reaperTimer);
  clearInterval(restoreTimer);
  watcher.close();
  sessionsWatcher.close();
  stopInterpreter();
  stopLiveTail();
  stopDnd();
  stopHid();
  stopMobileHttp();
  stopPanelWs();
  stopCurrent();
  stopT3BearerRenewal();
  process.exit(0);
});

process.on("SIGINT", () => {
  log("server", "SIGINT — shutting down");
  clearInterval(reaperTimer);
  clearInterval(restoreTimer);
  watcher.close();
  sessionsWatcher.close();
  stopInterpreter();
  stopLiveTail();
  stopDnd();
  stopHid();
  stopMobileHttp();
  stopPanelWs();
  stopCurrent();
  stopT3BearerRenewal();
  process.exit(0);
});
