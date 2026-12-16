/**
 * Supersede-on-arrival, shared by the Stop hook's ingest and the daemon's
 * provider turn watcher (#224): a raised hand holds only its latest update.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from "fs";
import { join } from "path";
import { PLAYED_DIR, QUEUE_DIR, STATE_DIR } from "./config.js";
import { isProcessing } from "./playback-locks.js";
import { log } from "./logger.js";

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
export function supersedePendingQueue(
  shortSession: string,
  sessionId: string,
  settledAway: boolean,
): void {
  // A settled thread's queued update is its raised hand (#166).
  if (sessionId === "unknown" || !(settledAway || isHandRaised(sessionId))) return;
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
