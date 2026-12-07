import { basename } from "path";
import { readFileSync, unlinkSync } from "fs";
import { loadEnv, lookupSessionName, loadMutedSessions, isNestedSession } from "./config.js";
import { resolveVoiceId } from "./elevenlabs.js";
import { handleDynamicResponse, handleAskUser, getCharacter } from "./dynamic-response.js";
import { replayLast } from "./audio.js";
import { stopCurrent } from "./player-process.js";
import { purgeSessionQueue, removeSessionState, setSessionState } from "./state.js";
import { consumePendingPhoneAck, writePhoneAck } from "./live-mode.js";
import { getPhrasesForVoice } from "./phrases.js";
import { log } from "./logger.js";

loadEnv();

// Hook callers pass text via --text-file so prompt/question text never sits
// in argv (ps-visible — audit H-5). Replay's numeric argv[4] is unaffected:
// the file path applies only when the flag is present.
function resolveTextArg(argv: string[]): string {
  const idx = argv.indexOf("--text-file");
  if (idx >= 0 && argv[idx + 1]) {
    const path = argv[idx + 1];
    try {
      const text = readFileSync(path, "utf-8");
      try {
        unlinkSync(path);
      } catch {}
      return text;
    } catch (err: any) {
      log("signal", `Failed to read --text-file: ${err.message}`);
      return "";
    }
  }
  return argv[4] || "";
}

const action = process.argv[2];
const sessionId = process.argv[3] || "";
const textArg = resolveTextArg(process.argv);

// Synthetic background/subagent <task-notification> prompts aren't real user
// prompts.
const syntheticPrompt = /^\s*<task-notification\b/.test(textArg);

// Muted sessions stay silent — checked BEFORE any Gemini/ElevenLabs call.
if (sessionId && loadMutedSessions().includes(sessionId)) {
  // A phone-reply marker never expires (#182), so the muted turn it was for
  // consumes it, or it would claim an unrelated prompt after unmute.
  if (action === "prompt-submitted" && !syntheticPrompt) consumePendingPhoneAck(sessionId);
  log("signal", `Session ${sessionId} muted — skipping ${action}`);
  process.exit(0);
}

// A child CLI run from inside another session, or a T3 subagent thread, is
// that session's work: no card, no ack, no question read (#167).
const hookAction = action === "prompt-submitted" || action === "ask-user";
if (sessionId && hookAction && isNestedSession(sessionId)) {
  log(
    "signal",
    `Session ${sessionId.slice(0, 12)} is nested in another session, skipping ${action}`,
  );
  removeSessionState(sessionId);
  process.exit(0);
}

const voiceId = resolveVoiceId(sessionId);
const sessionName = (sessionId && lookupSessionName(sessionId)) || undefined;

if (action === "prompt-submitted") {
  // Synthetic prompts skip before any side effects (no purge, no state flip,
  // no ack).
  if (syntheticPrompt) {
    log("signal", "Synthetic task-notification prompt — skipping");
    process.exit(0);
  }
  // You just gave the agent new instructions: purge its stale pending update
  // (supersede-consistent — moot now, still replayable in played/) BEFORE
  // flipping to working, so the ack's post-playback recompute doesn't re-raise
  // the hand off a queue file that no longer represents the world.
  if (sessionId) {
    purgeSessionQueue(sessionId);
    setSessionState(sessionId, "working");
  }
  // Reply came from the phone (handleReplyAction marker): route the ack there
  // as a free cached clip — never Mac ffplay, never paid synthesis.
  if (sessionId && consumePendingPhoneAck(sessionId)) {
    const files = voiceId ? getPhrasesForVoice(voiceId, "ack") : [];
    const pick = files.length ? files[Math.floor(Math.random() * files.length)] : null;
    writePhoneAck({
      sessionId,
      ackFile: pick && voiceId ? `${voiceId}/${basename(pick)}` : null,
      character: (voiceId && getCharacter(voiceId)?.name) || null,
      at: new Date().toISOString(),
    });
    log("signal", `UserPromptSubmit → phone ack (${pick ? basename(pick) : "chip only"})`);
    process.exit(0);
  }
  log(
    "signal",
    `UserPromptSubmit → dynamic response (voice=${voiceId}, prompt=${textArg.slice(0, 60)})`,
  );
  const played = await handleDynamicResponse(voiceId, textArg, sessionId || undefined, sessionName);
  if (!played) log("signal", "No response generated — silent");
} else if (action === "ask-user") {
  log("signal", `AskUser → reading question (voice=${voiceId}, question=${textArg.slice(0, 60)})`);
  const played = await handleAskUser(voiceId, textArg, sessionId || undefined, sessionName);
  if (!played) log("signal", "No question read — silent");
} else if (action === "replay") {
  const nth = parseInt(textArg, 10) || 1;
  const speedArg = process.argv[5];
  const speed = speedArg != null && speedArg !== "" ? parseFloat(speedArg) : undefined;
  log(
    "signal",
    `Replay request — playing ${nth === 1 ? "last" : `${nth}th from last`} message${speed != null ? ` at ${speed}x` : ""}`,
  );
  // "Say that again" REPLACES whatever is playing — never talks over it.
  // This also keeps the playback PID files single-writer so stop.sh works.
  stopCurrent();
  // Optional argv[6]: replay the latest message from one specific session.
  const forSession = process.argv[6] || undefined;
  const code = await replayLast(nth, speed ?? 1.0, forSession);
  if (code !== 0) log("signal", "Nothing to replay");
} else {
  console.error(`Unknown signal: ${action}`);
  process.exit(1);
}
