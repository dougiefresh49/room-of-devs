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
} from "./config.js";
import { isProcessing } from "./playback-locks.js";
import { setSessionState } from "./state.js";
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

// Exclusive lock (O_EXCL file) around the dedup compare-and-write. The Stop
// hook and a settled T3 thread's SessionEnd can ingest the same turn at the
// same moment; without it both read the old hash and both queue (#102).
// A lock older than 10s is a crashed ingest's leftover and is taken over.
function lockDedup(lockPath: string): (() => void) | null {
  const deadline = Date.now() + 3000;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      closeSync(openSync(lockPath, "wx"));
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {}
      };
    } catch (err: any) {
      if (err?.code !== "EEXIST") return null;
    }
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > 10_000) unlinkSync(lockPath);
    } catch {}
    if (Date.now() > deadline) return null;
    Atomics.wait(nap, 0, 0, 50);
  }
}

// Keyed by session so two sessions finishing with the same text ("Done.")
// don't dedup across each other.
function isDuplicate(text: string, shortSession: string): boolean {
  const dedupFile = join(TTS_DIR, `.last_cc_hash_${shortSession}`);
  const hash = createHash("md5").update(text).digest("hex").slice(0, 12);
  const unlock = lockDedup(`${dedupFile}.lock`);
  // Fail closed: no lock means another ingest may be queueing this turn.
  if (!unlock) {
    log("ingest", `Dedup lock busy for ${shortSession}, skipping`);
    return true;
  }
  try {
    try {
      if (existsSync(dedupFile)) {
        const last = readFileSync(dedupFile, "utf-8").trim();
        if (last === hash) return true;
      }
    } catch {}
    writeFileSync(dedupFile, hash);
    return false;
  } finally {
    unlock();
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

if (!transcriptPath || !existsSync(transcriptPath)) {
  log("ingest", `No transcript: ${transcriptPath}`);
  process.exit(0);
}

// The transcript may still be flushing when the Stop hook fires — retry
// briefly instead of a fixed sleep (usually returns on the first pass).
let text: string | null = extractAssistantText(transcriptPath);
for (let attempt = 0; !text && attempt < 5; attempt++) {
  await new Promise((r) => setTimeout(r, 200));
  text = extractAssistantText(transcriptPath);
}
if (!text) {
  log("ingest", "No assistant text in transcript");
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
  setSessionState(sessionId, "hand_raised");
}

const scriptsDir = join(TTS_DIR, "scripts");
const notifyScript = join(scriptsDir, "notify_queued.sh");
if (existsSync(notifyScript)) {
  try {
    spawnSync("bash", [notifyScript, filepath], { stdio: "ignore" });
  } catch {}
}
