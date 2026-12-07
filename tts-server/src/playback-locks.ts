import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, renameSync } from "fs";
import { STREAM_LOCK, PROCESSING_DIR } from "./config.js";
import { log } from "./logger.js";
import { join } from "path";

export function isProcessing(basename: string): boolean {
  const marker = join(PROCESSING_DIR, basename);
  if (!existsSync(marker)) return false;
  const pid = readFileSync(marker, "utf-8").trim();
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Atomically remove a stale lock/marker file so exactly ONE contender may
 * proceed to re-create it. A bare unlink+wx pair races: two processes can
 * both observe the stale file, both unlink (the second deleting the first's
 * fresh claim), and both win. rename() is atomic — only one succeeds; the
 * loser gets ENOENT and must back off.
 */
function takeoverStale(path: string): boolean {
  const quarantine = `${path}.stale.${process.pid}`;
  try {
    renameSync(path, quarantine);
  } catch {
    return false; // another process won the takeover (or holder came back)
  }
  try {
    unlinkSync(quarantine);
  } catch {
    /* best-effort — quarantine files are inert */
  }
  return true;
}

// Atomic claim: exclusive-create the marker so two processes (daemon +
// manual play_node.sh) can't both pass an isProcessing() check and
// double-spend Gemini/ElevenLabs on the same queue file.
export function claimProcessing(basename: string): boolean {
  mkdirSync(PROCESSING_DIR, { recursive: true });
  const marker = join(PROCESSING_DIR, basename);
  try {
    writeFileSync(marker, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    if (isProcessing(basename)) return false; // live holder
    if (!takeoverStale(marker)) return false; // lost the reclaim race
    try {
      writeFileSync(marker, String(process.pid), { flag: "wx" });
      return true;
    } catch {
      return false;
    }
  }
}

export function clearProcessing(basename: string): void {
  try {
    unlinkSync(join(PROCESSING_DIR, basename));
  } catch {}
}

// Every in-daemon holder writes the same PID into the lock file, so the PID
// alone can't say WHICH caller holds it. Each successful acquire mints a token;
// releaseLock() only removes the lock while that token is still the holder.
// A late release (the phone grant's final one, after a Mac clip took the lock
// during its playback window) is then a no-op instead of dropping the Mac
// clip's lock (#148). The file format stays a bare PID for the shell readers.
export type LockToken = symbol;
let heldToken: LockToken | null = null;

function writeLockFile(): LockToken {
  writeFileSync(STREAM_LOCK, String(process.pid), { flag: "wx" });
  heldToken = Symbol("stream-lock");
  return heldToken;
}

export function acquireLock(): LockToken | null {
  // Exclusive-create, like claimProcessing: holders include OTHER processes
  // (phrases.ts, announce.ts, play_node.sh), so a check-then-write here was
  // a real interprocess race — two winners talk over each other and the
  // second releaseLock() deletes the first's lock.
  try {
    return writeLockFile();
  } catch {
    // Lock exists — take over only from a dead holder.
    try {
      process.kill(Number(readFileSync(STREAM_LOCK, "utf-8").trim()), 0);
      return null; // live holder
    } catch {
      /* holder dead or lock unreadable — reclaim below */
    }
    if (!takeoverStale(STREAM_LOCK)) return null; // lost the reclaim race
    try {
      return writeLockFile();
    } catch {
      return null; // a third process created a fresh lock first
    }
  }
}

// Timeout must exceed the longest possible playback (~4-5 min for a
// 4,800-char message), otherwise we steal the lock from a live holder
// and talk over it.
export function waitForLock(timeoutMs = 600_000): Promise<LockToken> {
  return new Promise((resolve) => {
    const first = acquireLock();
    if (first) return resolve(first);
    const start = Date.now();
    const interval = setInterval(() => {
      const token = acquireLock();
      if (token) {
        clearInterval(interval);
        resolve(token);
      } else if (Date.now() - start > timeoutMs) {
        // Only steal from a dead holder; if it's alive, keep waiting.
        let holderAlive = false;
        try {
          const pid = Number(readFileSync(STREAM_LOCK, "utf-8").trim());
          process.kill(pid, 0);
          holderAlive = true;
        } catch {}
        const stolen = holderAlive ? null : acquireLock();
        if (stolen) {
          // acquireLock's wx path does the dead-holder takeover atomically —
          // a raw overwrite here could clobber a lock someone else just won.
          clearInterval(interval);
          log("audio", "Lock timeout — holder dead, stealing");
          resolve(stolen);
        }
      }
    }, 500);
  });
}

// Removes the lock file if it still holds our PID. False only when that unlink
// failed (EACCES and the like); a missing or foreign lock counts as released.
function unlinkOwnLock(): boolean {
  try {
    const stored = readFileSync(STREAM_LOCK, "utf-8").trim();
    if (stored === String(process.pid)) unlinkSync(STREAM_LOCK);
    return true;
  } catch (err: any) {
    if (err?.code === "ENOENT") return true;
    log("audio", `releaseLock: unlink failed (${err?.code ?? err})`);
    return false;
  }
}

let retryTimer: ReturnType<typeof setInterval> | null = null;

// Idempotent: releasing a token twice, or after another caller took the lock,
// leaves the current holder's lock alone. A failed unlink keeps the token and
// retries every second: most holders release once, and our live PID left in
// the lock would block playback until a daemon restart.
export function releaseLock(token: LockToken): void {
  if (token !== heldToken) {
    if (heldToken) log("audio", "releaseLock: lock has a newer holder — left in place");
    return;
  }
  if (unlinkOwnLock()) {
    heldToken = null;
    return;
  }
  if (retryTimer) return;
  retryTimer = setInterval(() => {
    if (heldToken === token && !unlinkOwnLock()) return;
    if (heldToken === token) heldToken = null;
    clearInterval(retryTimer!);
    retryTimer = null;
  }, 1000);
  retryTimer.unref();
}
