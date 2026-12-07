import {
  readFileSync,
  writeFileSync,
  unlinkSync,
  mkdirSync,
  linkSync,
  openSync,
  closeSync,
  constants,
} from "fs";
import { STREAM_LOCK, PROCESSING_DIR, TTS_DIR } from "./config.js";
import { log } from "./logger.js";
import { join } from "path";

/**
 * Whether the PID written in a lock or marker file names a live process.
 * Empty, zero, negative or non-numeric content names nobody: Number("") is 0,
 * and process.kill(0, 0) probes our own process group and succeeds, so an empty
 * lock left by a holder killed mid-create used to read as live forever (#156).
 */
export function holderAlive(content: string): boolean {
  const pid = Number(content.trim());
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readHolder(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

/**
 * Exclusive-create `path` holding our PID; throws (EEXIST) when it exists.
 * The PID goes into a private temp file that is hard-linked into place, so the
 * file never exists empty: a contender can't mistake a create in progress for
 * a crashed holder and take it over (#156).
 */
function createWithPid(path: string): void {
  // Short, fixed name in the TTS root, never beside the markers: a hard link
  // needs only the same filesystem, and no queue basename (marker names) can
  // collide with it or pass the 255-byte limit with a suffix.
  const tmp = join(TTS_DIR, `.lock-new.${process.pid}`);
  writeFileSync(tmp, String(process.pid));
  try {
    linkSync(tmp, path);
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* inert leftover */
    }
  }
}

export function isProcessing(basename: string): boolean {
  const content = readHolder(join(PROCESSING_DIR, basename));
  return content !== null && holderAlive(content);
}

// One guard serializes every stale reclaim (stream lock and markers alike).
// open(2) with O_EXLOCK takes a flock on it, which the kernel drops when the
// holder closes it, exits or dies, so the guard can never be left abandoned and
// is never removed or aged out (removing a flock file would let two contenders
// lock different inodes). Node doesn't export O_EXLOCK; 0x20 is its macOS
// <fcntl.h> value, and this daemon only runs on macOS.
const O_EXLOCK = 0x20;
const RECLAIM_GUARD = join(TTS_DIR, ".reclaim-guard");
// A holder keeps the guard for one read and one unlink, so contention clears
// in microseconds. The cap only matters if a holder is suspended (Ctrl-Z on a
// CLI play): the daemon's main thread then gives up instead of freezing.
const GUARD_WAIT_MS = 250;
const pause = new Int32Array(new SharedArrayBuffer(4));

function openReclaimGuard(): number | null {
  const deadline = Date.now() + GUARD_WAIT_MS;
  for (;;) {
    try {
      return openSync(
        RECLAIM_GUARD,
        constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK,
      );
    } catch (err: any) {
      if (err?.code !== "EAGAIN" || Date.now() >= deadline) {
        log("audio", `takeoverStale: reclaim guard unavailable (${err?.code ?? err})`);
        return null;
      }
      Atomics.wait(pause, 0, 0, 2);
    }
  }
}

/**
 * Remove a stale lock/marker file so its contenders can race to re-create it
 * (createWithPid lets exactly one win). The removal must never hit a fresh
 * claim. A bare unlink, or a rename-then-verify, can: a contender acting on
 * an older read of the dead PID removes or moves the winner's new file (#156).
 * So it happens only under the reclaim guard, and only after re-reading the
 * file there and finding its holder dead. While the guard is held, nobody
 * else can remove the file and no fresh claim can replace it (the path is
 * taken), so that read holds until the unlink.
 */
function takeoverStale(path: string): boolean {
  const fd = openReclaimGuard();
  if (fd === null) return false;
  try {
    const now = readHolder(path);
    if (now === null) return true; // already gone: the caller's create races fairly
    if (holderAlive(now)) return false; // a fresh claim
    unlinkSync(path);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

// Atomic claim: exclusive-create the marker so two processes (daemon +
// manual play_node.sh) can't both pass an isProcessing() check and
// double-spend Gemini/ElevenLabs on the same queue file.
export function claimProcessing(basename: string): boolean {
  mkdirSync(PROCESSING_DIR, { recursive: true });
  const marker = join(PROCESSING_DIR, basename);
  try {
    createWithPid(marker);
    return true;
  } catch {
    const seen = readHolder(marker);
    if (seen === null || holderAlive(seen)) return false; // released mid-check, or live holder
    if (!takeoverStale(marker)) return false; // lost the reclaim race
    try {
      createWithPid(marker);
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
  createWithPid(STREAM_LOCK);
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
    const seen = readHolder(STREAM_LOCK);
    if (seen === null || holderAlive(seen)) return null; // released mid-check (next poll gets it), or live holder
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
        const seen = readHolder(STREAM_LOCK);
        const stolen = seen !== null && holderAlive(seen) ? null : acquireLock();
        if (stolen) {
          // acquireLock does the dead-holder takeover under its guard —
          // a raw overwrite here could clobber a lock someone else just won.
          clearInterval(interval);
          log("audio", "Lock timeout — holder dead, stealing");
          resolve(stolen);
        }
      }
    }, 500);
  });
}

// Never removes the lock while another caller in this process holds a token
// (#148). With no token held, any release removes a lock still carrying our
// PID: that is an orphan from a release whose unlink failed, and cleaning it
// up on the next release is the recovery the PID-only release always had.
// A caller that never acquired passes null, which can only clean an orphan.
export function releaseLock(token: LockToken | null): void {
  if (heldToken && token !== heldToken) {
    log("audio", "releaseLock: lock has a newer holder — left in place");
    return;
  }
  heldToken = null;
  try {
    const stored = readFileSync(STREAM_LOCK, "utf-8").trim();
    if (stored === String(process.pid)) unlinkSync(STREAM_LOCK);
  } catch (err: any) {
    if (err?.code !== "ENOENT") log("audio", `releaseLock: unlink failed (${err?.code ?? err})`);
  }
}
