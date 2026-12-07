import { closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { log } from "./logger.js";

// Locked read-change-write of a JSON map file (#144). Writers of a shared map
// (session_voices.json, nicknames.json) read the whole file, change one key
// and rename a new file into place; two inside the same few milliseconds
// would drop one change. Each takes an O_EXCL `<path>.lock` around the whole
// cycle. The Python twin is scripts/lib/json_map_lock.py: same lock file,
// same timings, change both together.

const LOCK_WAIT_MS = 2000; // give up after this; never stall the daemon long
const LOCK_RETRY_MS = 15;
const LOCK_STALE_MS = 5000; // writers hold the lock for milliseconds; older = crashed

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

export function atomicWriteJson(path: string, data: unknown): void {
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, path);
}

function acquire(lockPath: string): void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return;
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
    }
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
        unlinkSync(lockPath);
        continue;
      }
    } catch (err: any) {
      if (err?.code === "ENOENT") continue; // released between our open and stat
      throw err;
    }
    if (Date.now() >= deadline) {
      throw new Error(`${lockPath} held for over ${LOCK_WAIT_MS}ms`);
    }
    sleepSync(LOCK_RETRY_MS);
  }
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
    try {
      unlinkSync(lockPath);
    } catch {}
  }
}
