import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import {
  QUEUE_DIR,
  PLAYED_DIR,
  STATE_DIR,
  TTS_DIR,
  loadEnv,
  lookupSessionName,
  loadMutedSessions,
  isNestedSession,
} from "./config.js";
import { isProcessing } from "./playback-locks.js";
import { removeSessionState, setSessionState } from "./state.js";
import { log } from "./logger.js";

loadEnv();

/** Claude Code session ids are UUIDs; reject anything else before it hits paths/argv. */
const SESSION_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

interface HookPayload {
  transcript_path?: string;
  session_id?: string;
}

function extractAssistantText(transcriptPath: string): string | null {
  try {
    const lines = readFileSync(transcriptPath, "utf-8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.type !== "assistant") continue;
      const content = entry.message?.content ?? [];
      const texts: string[] = [];
      for (const block of content) {
        if (typeof block === "string" && block.trim()) {
          texts.push(block.trim());
        } else if (block?.type === "text" && block.text?.trim()) {
          texts.push(block.text.trim());
        }
      }
      if (texts.length > 0) return texts.join("\n\n");
    }
  } catch (err: any) {
    log("ingest", `Error reading transcript: ${err.message}`);
  }
  return null;
}

// SessionEnd for a settled T3 thread (CR_SETTLE_FINAL=1, #102) speaks only a
// turn that finished (end_turn) in the last 10 minutes and that no Stop hook
// ran for: never an interrupted turn's progress text, which the live tailer
// may already have spoken, and never a turn Stop already decided (queued,
// deduped, or skipped with listening off; hook_stop.sh stamps the marker).
const SETTLE_FINAL_MAX_AGE_MS = 10 * 60 * 1000;

function settleFinalText(transcriptPath: string, shortSession: string): string | null {
  try {
    const lines = readFileSync(transcriptPath, "utf-8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      // Bookkeeping rows (system, cost-state, ...) trail a finished turn.
      if (entry.type !== "assistant" && entry.type !== "user") continue;
      if (entry.type !== "assistant" || entry.message?.stop_reason !== "end_turn") return null;
      const at = Date.parse(entry.timestamp ?? "");
      if (!(Date.now() - at <= SETTLE_FINAL_MAX_AGE_MS)) return null;
      try {
        if (statSync(join(TTS_DIR, `.stop_seen_${shortSession}`)).mtimeMs >= at) return null;
      } catch {
        /* no Stop has run for this session */
      }
      // Listening toggled since the turn ended: whether the owner wanted it
      // then is unknown, so don't speak it now.
      try {
        if (statSync(join(TTS_DIR, "listening.enabled")).mtimeMs >= at) return null;
      } catch {
        /* never toggled */
      }
      const texts: string[] = [];
      for (const block of entry.message?.content ?? []) {
        if (typeof block === "string" && block.trim()) texts.push(block.trim());
        else if (block?.type === "text" && block.text?.trim()) texts.push(block.text.trim());
      }
      return texts.length > 0 ? texts.join("\n\n") : null;
    }
  } catch (err: any) {
    log("ingest", `Error reading transcript: ${err.message}`);
  }
  return null;
}

const CLAIM_STALE_MS = 60 * 60 * 1000;

// A crashed ingest's claim blocks only its own text; later ingests of other
// texts sweep it. A live claim is milliseconds old, so this never races one.
function sweepStaleClaims(shortSession: string, keepHash: string): void {
  const prefix = `.cc_claim_${shortSession}_`;
  try {
    for (const f of readdirSync(TTS_DIR)) {
      if (!f.startsWith(prefix) || f === `${prefix}${keepHash}`) continue;
      const p = join(TTS_DIR, f);
      if (Date.now() - statSync(p).mtimeMs > CLAIM_STALE_MS) unlinkSync(p);
    }
  } catch {}
}

// Keyed by session so two sessions finishing with the same text ("Done.")
// don't dedup across each other. The Stop hook and a settled T3 thread's
// SessionEnd can ingest the same turn at once (#102), so the compare-and-
// write runs under a per-turn claim: an O_EXCL file named by the text's
// hash. Only the claim holder may queue the turn, and it re-reads the last
// hash after claiming, so a turn another ingest already finished is caught
// too. A claim is never taken over (no stale-lock race); fail closed.
function isDuplicate(text: string, shortSession: string): boolean {
  const dedupFile = join(TTS_DIR, `.last_cc_hash_${shortSession}`);
  const hash = createHash("md5").update(text).digest("hex").slice(0, 12);
  const claim = join(TTS_DIR, `.cc_claim_${shortSession}_${hash}`);
  try {
    closeSync(openSync(claim, "wx"));
  } catch (err: any) {
    log("ingest", `Turn already claimed by another ingest (${err?.code ?? err}), skipping`);
    return true;
  }
  try {
    sweepStaleClaims(shortSession, hash);
    try {
      if (existsSync(dedupFile)) {
        const last = readFileSync(dedupFile, "utf-8").trim();
        if (last === hash) return true;
      }
    } catch {}
    writeFileSync(dedupFile, hash);
    return false;
  } finally {
    try {
      unlinkSync(claim);
    } catch {}
  }
}

function isHandRaised(sessionId: string): boolean {
  try {
    const p = join(STATE_DIR, `${sessionId}.json`);
    if (!existsSync(p)) return false;
    const data = JSON.parse(readFileSync(p, "utf-8")) as { state?: string };
    return data.state === "hand_raised";
  } catch {
    return false;
  }
}

// Supersede-on-arrival: a raised hand holds only the latest update. Archive
// the previous queue file unless it's mid-synthesis (live claimProcessing marker).
function supersedePendingQueue(shortSession: string, sessionId: string): void {
  if (sessionId === "unknown" || !isHandRaised(sessionId)) return;
  const suffix = `-cc-${shortSession}.json`;
  try {
    if (!existsSync(QUEUE_DIR)) return;
    mkdirSync(PLAYED_DIR, { recursive: true });
    for (const f of readdirSync(QUEUE_DIR)) {
      if (!f.endsWith(suffix)) continue;
      if (isProcessing(f)) {
        log("ingest", `Skipping supersede of ${f} — mid-synthesis`);
        continue;
      }
      try {
        renameSync(join(QUEUE_DIR, f), join(PLAYED_DIR, f));
        log("ingest", `Superseded: ${f} → played/`);
      } catch (err: any) {
        log("ingest", `Supersede move failed for ${f}: ${err.message}`);
      }
    }
  } catch (err: any) {
    log("ingest", `supersedePendingQueue failed: ${err.message}`);
  }
}

let payload: HookPayload = {};
try {
  const stdin = readFileSync(0, "utf-8").trim();
  if (stdin) payload = JSON.parse(stdin);
} catch {
  log("ingest", "No valid JSON on stdin");
  process.exit(0);
}

const transcriptPath = payload.transcript_path ?? "";
const rawSessionId = payload.session_id ?? "unknown";
if (!SESSION_ID_RE.test(rawSessionId)) {
  log("ingest", `Rejected invalid session_id (${rawSessionId.length} chars)`);
  process.exit(0);
}
const sessionId = rawSessionId;

// A child CLI run from inside another session, or a T3 subagent thread, is
// that session's work: never spoken and never a card (#167). A card its first
// hook made before T3 recorded the subagent goes now.
if (isNestedSession(sessionId)) {
  log("ingest", `Session ${sessionId.slice(0, 12)} is nested in another session, skipping`);
  removeSessionState(sessionId);
  process.exit(0);
}

if (!transcriptPath || !existsSync(transcriptPath)) {
  log("ingest", `No transcript: ${transcriptPath}`);
  process.exit(0);
}

// The transcript may still be flushing when the Stop hook fires — retry
// briefly instead of a fixed sleep (usually returns on the first pass).
const settleFinal = process.env.CR_SETTLE_FINAL === "1";
const extract = settleFinal
  ? (path: string) => settleFinalText(path, sessionId.slice(0, 12))
  : extractAssistantText;
let text: string | null = extract(transcriptPath);
for (let attempt = 0; !text && attempt < 5; attempt++) {
  await new Promise((r) => setTimeout(r, 200));
  text = extract(transcriptPath);
}
if (!text) {
  log(
    "ingest",
    settleFinal ? "Settle: no fresh completed turn to queue" : "No assistant text in transcript",
  );
  process.exit(0);
}

const shortSession = sessionId.slice(0, 12);

if (isDuplicate(text, shortSession)) {
  log("ingest", "Duplicate response — skipping");
  process.exit(0);
}

const now = Date.now();
const epoch = Math.floor(now / 1000);
// Millisecond suffix avoids same-second filename collisions (B8).
const ms = String(now % 1000).padStart(3, "0");
const filename = `${epoch}-${ms}-cc-${shortSession}.json`;
const filepath = join(QUEUE_DIR, filename);

mkdirSync(QUEUE_DIR, { recursive: true });
supersedePendingQueue(shortSession, sessionId);

const sessionName = lookupSessionName(sessionId) ?? "Claude Code";

const data = {
  text,
  conversation_id: sessionId,
  generation_id: "",
  model: "claude-code",
  timestamp: String(epoch),
  thread_title: sessionName,
  spoken: false,
  source: "claude-code",
};

// Atomic tmp+rename so chokidar sees a complete file (P-4 / issue #60 partial).
const tmpPath = `${filepath}.tmp`;
writeFileSync(tmpPath, JSON.stringify(data, null, 2));
renameSync(tmpPath, filepath);
log("ingest", `Queued: ${filename} (${text.length} chars)`);

// Raise the hand for this session (has an undelivered update). Mute check
// first — muted sessions never raise hands. setSessionState keeps the existing
// raisedAt if already raised (supersede keeps FIFO position).
if (sessionId !== "unknown" && !loadMutedSessions().includes(sessionId)) {
  // Settle-final runs for a T3 card the reaper may already have cleaned; the
  // raised card must stay sdk so the settled reaper holds it, not the pid one.
  setSessionState(sessionId, "hand_raised", settleFinal ? { sdk: true } : undefined);
}

const scriptsDir = join(TTS_DIR, "scripts");
const notifyScript = join(scriptsDir, "notify_queued.sh");
if (existsSync(notifyScript)) {
  try {
    spawnSync("bash", [notifyScript, filepath], { stdio: "ignore" });
  } catch {}
}
