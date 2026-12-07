import { spawn, type ChildProcess } from "child_process";
import { writeFileSync } from "fs";
import { loadConfig } from "./config.js";
import { log } from "./logger.js";
import type { TTSStream, WordTiming } from "./elevenlabs.js";
import { residualTempo } from "./tts-speed.js";
import { basename } from "path";
import { saveReplayFile, openReplayWriter, type ReplayMeta } from "./replay-store.js";
import {
  type PlaybackContext,
  beginSessionSpeaking,
  endSessionPlayback,
  writeNowPlaying,
  phoneGrantDurationMs,
  PHONE_GRANT_SLACK_MS,
  activePhoneGrantId,
  phoneGrantDone,
  clearNowPlaying,
  beginSessionPlayback,
  stampReplayFileCas,
} from "./now-playing.js";
import {
  playerRef,
  writePidFiles,
  cleanup,
  startSuspendHealer,
  PLAYBACK_FILE_REF,
  AUDIO_REF,
} from "./player-process.js";
import type { AlignmentTuples } from "./protocol/index.js";

function toTuples(words: WordTiming[]): AlignmentTuples {
  return words.map((w) => [w.word, w.startMs]);
}

/** Where playStreamBuffer sends synthesized audio. "none" = buffer → replay only. */
export type StreamSink = "ffplay" | "none";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Early-stop drains outlive playStreamBuffer's resolution. The `once` process
// exits right after playback settles — it must await this first, or the drain
// (and the complete replay file) dies with the process.
let pendingDrain: Promise<void> | null = null;
export function awaitPendingDrain(capMs = 95_000): Promise<void> {
  if (!pendingDrain) return Promise.resolve();
  // The drain's 90s cap only ticks per received chunk — a fully stalled
  // stream would never resolve it. Cap the wait so `once` always exits.
  return Promise.race([pendingDrain, new Promise<void>((r) => setTimeout(r, capMs).unref?.())]);
}

/** Stream synthesis into a replay file; phone plays it live. No Mac speakers. */
async function playStreamToPhone(
  audioStream: AsyncIterable<Uint8Array>,
  queueFile: string,
  ctx: PlaybackContext,
  replayMeta: ReplayMeta | undefined,
  getWords: (() => WordTiming[]) | undefined,
  tempoRate: number,
  onPersisted?: () => void,
): Promise<number> {
  const grantId = basename(queueFile);
  const captioned = !!getWords && ctx !== "meta";
  const sessionId = ctx !== "meta" ? ctx.sessionId : "";

  if (replayMeta) replayMeta.playbackRate = tempoRate;
  const writer = openReplayWriter(queueFile, replayMeta);
  if (!writer) return 1;

  // Stamp on FIRST chunk (file exists on disk from that moment) — the phone
  // starts streaming /live-audio/ within ~1s instead of waiting for the full
  // synthesis. The queue item is NOT retired yet (see onPersisted below).
  let startedAt = "";
  let startedPerf = 0; // monotonic twin of startedAt, for the window deadline
  let total = 0;
  try {
    for await (const chunk of audioStream) {
      await writer.write(chunk);
      total += chunk.length;
      if (!startedAt) {
        startedAt = new Date().toISOString();
        startedPerf = performance.now();
        beginSessionSpeaking(ctx);
        if (sessionId) {
          writeNowPlaying(sessionId, replayMeta, undefined, startedAt, tempoRate, {
            replayFile: writer.filename,
            grantId,
            synthesisComplete: false,
          });
        }
      }
    }
  } catch (err: any) {
    log("audio", `Phone-sink stream error: ${err.message}`);
    writer.abort();
    if (startedAt && activePhoneGrantId() === grantId) clearNowPlaying();
    endSessionPlayback(ctx, grantId);
    return 1;
  }

  if (total === 0) {
    log("audio", "Phone-sink: empty stream — nothing to save");
    writer.abort();
    return 1;
  }

  const alignment = captioned ? toTuples(getWords!()) : undefined;
  if (replayMeta && captioned) replayMeta.alignment = alignment;

  const replayFile = await writer.finalize(replayMeta);
  if (!replayFile) {
    if (startedAt && activePhoneGrantId() === grantId) clearNowPlaying();
    endSessionPlayback(ctx, grantId);
    return 1;
  }

  // Finalize re-stamp: same startedAt, now with alignment + complete flag —
  // SSE broadcasts it even though nowPlayingKey doesn't change. Skipped when
  // the phone already sent phone_done mid-synthesis: a re-stamp would erase it.
  // A failed re-stamp must not skip onPersisted: the item is billed and saved.
  if (sessionId && !phoneGrantDone(grantId)) {
    try {
      writeNowPlaying(sessionId, replayMeta, alignment, startedAt, tempoRate, {
        replayFile,
        grantId,
        synthesisComplete: true,
      });
    } catch (err: any) {
      log("audio", `Phone grant ${grantId}: finalize re-stamp failed: ${err.message}`);
    }
  }

  // Credits are spent and the audio is durably saved — retire the queue item
  // NOW, not after the playback window, so a crash mid-wait can't leave it
  // re-buyable. The caller also frees the stream lock here: phone playback
  // doesn't hold it.
  onPersisted?.();

  // Monotonic clock throughout, so a wall-clock jump can't stretch the wait.
  const deadline = startedPerf + phoneGrantDurationMs(alignment, tempoRate) + PHONE_GRANT_SLACK_MS;
  const waitMs = Math.max(0, deadline - performance.now());
  log(
    "audio",
    `Phone grant ${grantId}: waiting up to ${Math.round(waitMs / 1000)}s for playback window`,
  );
  // Poll, not one sleep, so the serial queue moves on within a second of the
  // phone's phone_done. Only that ends it early: a Mac handoff, a supersede
  // or a Mac clip's cleanup can close our frame while the phone still plays.
  while (performance.now() < deadline && !(sessionId && phoneGrantDone(grantId))) {
    await sleep(Math.min(1000, deadline - performance.now()));
  }
  const leftMs = deadline - performance.now();
  if (leftMs > 0) {
    log(
      "audio",
      `Phone grant ${grantId}: phone_done, window closed early (${Math.round(leftMs / 1000)}s left)`,
    );
  }

  // Compare-and-set: newer playback (e.g. Mac auto-play) may own now-playing
  // by the time our window closes — never stamp someone else's record.
  if (activePhoneGrantId() === grantId) {
    clearNowPlaying();
  }
  endSessionPlayback(ctx, grantId);
  return 0;
}

export function playStreamBuffer(
  tts: TTSStream,
  queueFile: string,
  ctx: PlaybackContext = "meta",
  replayMeta?: ReplayMeta,
  // When provided (timestamps path), poll accumulated word timings and thread
  // them into .now-playing.json (live) + the replay sidecar (persisted).
  getWords?: () => WordTiming[],
  sink: StreamSink = "ffplay",
  // Called once the replay + now-playing are durably written (phone sink) —
  // the caller retires the queue item here, before the playback-window wait.
  onPersisted?: () => void,
): Promise<number> {
  const grantId = basename(queueFile);
  return new Promise((resolve) => {
    let spawned: ChildProcess | undefined;
    // An async executor swallowed any throw and left this promise pending, so
    // the caller's finally (processing marker, stream lock) never ran (#157).
    // The body runs as its own async function and a throw resolves 1.
    (async () => {
      // tts.elSpeed is what the request baked in (up to 1.2x on v3, none on
      // v4); the player makes up the rest of today's speed.
      const audioStream = tts.audio;
      const elSpeed = tts.elSpeed;
      const rawSpeed = loadConfig().default_speed;
      const tempoRate = residualTempo(rawSpeed, elSpeed);
      if (replayMeta) replayMeta.elSpeed = elSpeed;

      if (sink === "none") {
        resolve(
          await playStreamToPhone(
            audioStream,
            queueFile,
            ctx,
            replayMeta,
            getWords,
            tempoRate,
            onPersisted,
          ),
        );
        return;
      }

      const ffplayArgs = ["-nodisp", "-autoexit", "-loglevel", "quiet", "-i", "pipe:0"];
      if (tempoRate !== 1.0) {
        ffplayArgs.push("-af", `atempo=${tempoRate}`);
        log("audio", `Applying atempo=${tempoRate} (target=${rawSpeed}x, el=${elSpeed}x)`);
      }

      // Stable playback start for the whole session so progressive alignment
      // updates keep the same reference point (Date.now() - startedAt).
      const startedAt = new Date().toISOString();
      const captioned = !!getWords && ctx !== "meta";
      const sessionId = ctx !== "meta" ? ctx.sessionId : "";
      let lastNpWrite = 0;
      const pushAlignment = (force = false) => {
        if (!captioned) return;
        const now = Date.now();
        if (!force && now - lastNpWrite < 300) return;
        lastNpWrite = now;
        try {
          writeNowPlaying(sessionId, replayMeta, toTuples(getWords!()), startedAt, tempoRate);
        } catch {}
      };

      try {
        beginSessionPlayback(ctx, replayMeta, startedAt, tempoRate);
      } catch (err: any) {
        // The phone pauses on this frame, so without it the Mac stays quiet.
        // The stream is paid for: save it to replay and report a failure.
        log("audio", `Now-playing write failed, saving to replay only: ${err?.message ?? err}`);
        const chunks: Uint8Array[] = [];
        try {
          for await (const chunk of audioStream) chunks.push(chunk);
        } catch (streamErr: any) {
          log("audio", `Stream error while saving: ${streamErr?.message ?? streamErr}`);
        }
        if (replayMeta) {
          replayMeta.playbackRate = tempoRate;
          if (captioned) replayMeta.alignment = toTuples(getWords!());
        }
        if (chunks.length) saveReplayFile(chunks, queueFile, replayMeta);
        endSessionPlayback(ctx, basename(queueFile));
        resolve(1);
        return;
      }
      const child = spawn("ffplay", ffplayArgs, {
        stdio: ["pipe", "ignore", "ignore"],
      });
      playerRef.current = child;

      const replayChunks: Uint8Array[] = [];
      // Early-stop drain: keep consuming ElevenLabs after ffplay dies (credits
      // already spent) so the replay file is complete. Hard-capped at 90s from
      // player-kill (not stream start).
      const DRAIN_CAP_MS = 90_000;
      let streamDone = false;
      let playerClosed = false;
      let replaySaved = false;
      let drainDeadline: number | null = null;
      // Set before we kill the player ourselves, so a close after EOF still
      // reports the stop instead of success (no victory line).
      let forcedCode: number | null = null;
      // Holder object: the resolver is assigned inside the close callback, which
      // TS flow analysis can't see — a plain let narrows to never at the call.
      const drain: { done: (() => void) | null } = { done: null };

      const saveAndStampReplay = () => {
        if (replaySaved || replayChunks.length === 0) return;
        replaySaved = true;
        if (replayMeta) {
          replayMeta.playbackRate = tempoRate;
          if (captioned) replayMeta.alignment = toTuples(getWords!());
        }
        const filename = saveReplayFile(replayChunks, queueFile, replayMeta);
        // B2: stamp into live or endedAt now-playing (CAS on sessionId+startedAt).
        if (filename && sessionId) {
          stampReplayFileCas(sessionId, startedAt, filename);
        }
      };

      let settled = false;
      const stopHealer = startSuspendHealer(child);
      const settle = (code: number) => {
        if (settled) return;
        settled = true;
        stopHealer();
        if (playerRef.current === child) playerRef.current = null;
        cleanup();
        // The queue file being played is still in queue/ here — the daemon moves
        // it to played/ only after this promise resolves — so exclude it from the
        // recompute scan, or it would re-derive a phantom hand for itself.
        endSessionPlayback(ctx, basename(queueFile));
        resolve(code);
      };

      // Missing ffplay → spawn "error" (close never fires): resolve instead
      // of wedging drainQueue. stdin "error" swallows EPIPE when playback is
      // killed mid-stream, which would otherwise crash the watcher.
      child.on("error", (err) => {
        // A spawned player (pid set) whose signal failed is still alive:
        // close settles it, or the lock is freed under it (#157).
        if (child.pid !== undefined) {
          log("audio", `ffplay error: ${err.message}`);
          return;
        }
        log("audio", `ffplay spawn error: ${err.message}`);
        playerClosed = true;
        settle(1);
      });
      child.stdin?.on("error", () => {});

      child.on("close", (code) => {
        playerClosed = true;
        if (streamDone) {
          // Normal path: stream already finished (and usually already saved).
          saveAndStampReplay();
          settle(forcedCode ?? code ?? 0);
          return;
        }
        // Early stop (stop button / handoff): settle now — the caller's finally
        // releases the lock right after resolve, in the correct order (old state
        // published first). A detached drain keeps filling replayChunks and
        // saves on completion/cap. Exit code 130 = stopped, never "success"
        // (SIGTERM yields code null; ?? 0 would fire the victory line).
        drainDeadline = Date.now() + DRAIN_CAP_MS;
        pendingDrain = new Promise<void>((r) => {
          drain.done = r;
        });
        settle(130);
      });
      // From here on only the close (or error) handler settles (#157).
      spawned = child;

      // A failed bookkeeping write stops the Mac player but keeps the paid
      // stream: the early-stop drain below still saves the replay (#157).
      try {
        writePidFiles(child.pid);
        writeFileSync(PLAYBACK_FILE_REF, queueFile);
        writeFileSync(AUDIO_REF, "streaming");
      } catch (err: any) {
        log("audio", `Playback bookkeeping failed, stopping player: ${err?.message ?? err}`);
        forcedCode = 130;
        child.kill("SIGTERM");
      }

      try {
        for await (const chunk of audioStream) {
          replayChunks.push(chunk);
          if (!playerClosed && child.stdin && !child.stdin.destroyed) {
            child.stdin.write(chunk);
          }
          if (!playerClosed) pushAlignment();
          // Detached drain after player-kill — stop at the hard cap.
          if (playerClosed && drainDeadline != null && Date.now() >= drainDeadline) {
            log("audio", "Early-stop drain hit 90s cap — saving what we have");
            break;
          }
        }
        streamDone = true;
        if (!playerClosed) {
          child.stdin?.end();
          // Network stream finishes well ahead of realtime playback — flush the
          // full alignment now so the panel has every word before audio drains.
          pushAlignment(true);
          // Full audio is in hand while ffplay is still playing — save + stamp
          // so a mid-playback handoff already has replayFile on the record.
          saveAndStampReplay();
        } else {
          // Player died first: this is the detached drain completing (or capped).
          saveAndStampReplay();
        }
      } catch (err: any) {
        log("audio", `Stream pipe error: ${err?.message ?? err}`);
        streamDone = true;
        if (!playerClosed) {
          forcedCode = 1;
          child.kill("SIGTERM");
        } else {
          // Drain blew up after early stop — still persist what we buffered.
          saveAndStampReplay();
        }
      } finally {
        drain.done?.();
      }
    })().catch((err: any) => {
      log("audio", `playStreamBuffer failed: ${err?.message ?? err}`);
      if (spawned) {
        // Mac sink: the close handler settles and resolves. Resolving here
        // would let the caller free the lock under a live player.
        if (spawned.exitCode === null && spawned.signalCode === null) spawned.kill("SIGTERM");
        return;
      }
      if (sink === "none") {
        // Phone sink: end this grant's frame, as its own error paths do.
        try {
          if (activePhoneGrantId() === grantId) clearNowPlaying();
          endSessionPlayback(ctx, grantId);
        } catch {}
      }
      resolve(1);
    });
  });
}
