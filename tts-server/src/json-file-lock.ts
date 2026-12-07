import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { log } from "./logger.js";

// Locked read-change-write of a JSON map file (#144). Writers of a shared map
// (session_voices.json, nicknames.json) read the whole file, change one key
// and rename a new file into place; two inside the same few milliseconds
// would drop one change. Each takes an O_EXCL `<path>.lock` around the whole
// cycle. The Python twin is scripts/lib/json_map_lock.py: same lock file,
// same timings, change both together.

const LOCK_WAIT_MS = 2000; // give up after this; never stall the daemon long
const LOCK_RETRY_MS = 15;
const LOCK_EMPTY_MS = 1000; // no pid written this long after O_EXCL create: orphaned
const LOCK_MAX_AGE_MS = 30_000; // any lock this old: a crashed holder whose pid was reused

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

export function atomicWriteJson(path: string, data: unknown): void {
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, path);
}

function lockPid(lockPath: string): number {
  try {
    if (!lstatSync(lockPath).isFile()) return 0; // never open a pipe or symlink: the read could block
    return parseInt(readFileSync(lockPath, "utf-8").trim(), 10) || 0;
  } catch {
    return 0;
  }
}

// The holder's pid no longer runs, or it never wrote one in LOCK_EMPTY_MS.
// A paused but live holder keeps its lock up to LOCK_MAX_AGE_MS: breaking it
// sooner would let the holder rename its stale snapshot over a newer write.
function holderGone(lockPath: string): boolean {
  const ageMs = Date.now() - lstatSync(lockPath).mtimeMs;
  if (ageMs > LOCK_MAX_AGE_MS) return true;
  const pid = lockPid(lockPath);
  if (pid > 0) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (err: any) {
      return err?.code === "ESRCH";
    }
  }
  return ageMs > LOCK_EMPTY_MS;
}

function acquire(lockPath: string): void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let fd: number | null = null;
    try {
      fd = openSync(lockPath, "wx");
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
    }
    if (fd !== null) {
      try {
        writeFileSync(fd, String(process.pid));
      } catch (err) {
        closeSync(fd);
        unlinkSync(lockPath);
        throw err;
      }
      closeSync(fd);
      return;
    }
    try {
      if (holderGone(lockPath)) {
        unlinkSync(lockPath);
        continue;
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err; // ENOENT: released between our open and check
    }
    if (Date.now() >= deadline) {
      throw new Error(`${lockPath} held for over ${LOCK_WAIT_MS}ms`);
    }
    sleepSync(LOCK_RETRY_MS);
  }
}

// Only our own lock: if it was broken and retaken, it is someone else's.
function release(lockPath: string): void {
  if (lockPid(lockPath) !== process.pid) return;
  try {
    unlinkSync(lockPath);
  } catch {}
}

/**
 * Run `mutate(data)` under `<path>.lock`; write tmp+rename if it returns true.
 * A missing file reads as {}. Throws on a corrupt or non-object file, on a
 * lock still held after LOCK_WAIT_MS (logged), or on a write error. Returns
 * whether the file was written.
 */
export function updateJsonFile(
  path: string,
  mutate: (data: Record<string, unknown>) => boolean,
): boolean {
  const lockPath = `${path}.lock`;
  try {
    acquire(lockPath);
  } catch (err: any) {
    log("state", `Gave up writing ${path}: ${err?.message ?? err}`);
    throw err;
  }
  try {
    let data: Record<string, unknown> = {};
    let raw: string | null = null;
    try {
      raw = readFileSync(path, "utf-8");
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${path} is not a JSON object`);
      }
      data = parsed as Record<string, unknown>;
    }
    if (!mutate(data)) return false;
    atomicWriteJson(path, data);
    return true;
  } finally {
    release(lockPath);
  }
}
