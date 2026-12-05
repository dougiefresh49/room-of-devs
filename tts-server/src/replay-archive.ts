// Keeps every replay from the archived characters indefinitely, outside the
// 20-file replay/ retention (issue #127). Save time hardlinks the MP3 into a
// local spool (same volume, so free and immune to pruning); the spool then
// moves to the external drive whenever it is mounted.
import { copyFileSync, existsSync, linkSync, mkdirSync, promises as fsp } from "fs";
import { join } from "path";
import { TTS_DIR } from "./config.js";
import { log } from "./logger.js";
import type { ReplayMeta } from "./replay-store.js";

// Character name (characters.json) -> archive folder.
const ARCHIVED: Record<string, string> = {
  Michelangelo: "mikey",
  Donatello: "donnie",
};

const SPOOL_DIR = join(TTS_DIR, "archive");
const DRIVE_MEDIA = "/Volumes/Seagate 4TB/media";
const DEST_DIR = join(DRIVE_MEDIA, "room-of-devs");
const DRAIN_INTERVAL_MS = 5 * 60_000;

/** Spool one finished replay (replayDir/filename + its sidecar) if its character is archived. */
export function archiveReplay(replayDir: string, filename: string, meta?: ReplayMeta): void {
  const folder = meta?.character ? ARCHIVED[meta.character] : undefined;
  if (!folder) return;
  try {
    // filename is `<iso-ts>_<label>.mp3`; the timestamp alone names the archive
    // copy, falling back to the full name if two saves share a millisecond.
    const stamp = filename.split("_")[0];
    const dir = join(SPOOL_DIR, folder, stamp.slice(0, 7));
    mkdirSync(dir, { recursive: true });
    let base = stamp;
    // Spool only: timestamps only move forward, so an older file on the drive
    // cannot share this name, and the drive stays off the save path.
    if (existsSync(join(dir, `${base}.mp3`))) base = filename.replace(/\.mp3$/, "");
    linkSync(join(replayDir, filename), join(dir, `${base}.mp3`));
    const sidecar = join(replayDir, filename.replace(/\.mp3$/, ".json"));
    if (existsSync(sidecar)) copyFileSync(sidecar, join(dir, `${base}.json`));
  } catch (err: any) {
    log("audio", `Archive spool failed for ${filename}: ${err.message}`);
  }
  // Off the save path: the drive check can wait on a spun-down disk.
  setImmediate(() => void drainSpool());
}

/** Drain at boot and every few minutes, so a replugged drive catches up without a new save. */
export function startArchiveDrain(): void {
  setImmediate(() => void drainSpool());
  setInterval(() => void drainSpool(), DRAIN_INTERVAL_MS).unref();
}

// True only when DRIVE_MEDIA sits on a mounted volume. A plain folder left at
// that path on the boot disk (same device as /) does not count.
async function driveMounted(): Promise<boolean> {
  try {
    const [media, root] = await Promise.all([fsp.stat(DRIVE_MEDIA), fsp.stat("/")]);
    return media.dev !== root.dev;
  } catch {
    return false;
  }
}

// fsync (plain, not F_FULLFSYNC: Node has no binding; a drive pulled without
// eject can still lose the last write).
async function syncPath(p: string, flags: string): Promise<void> {
  const fh = await fsp.open(p, flags);
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

// link() fails with EEXIST instead of replacing, so a rare same-millisecond
// name clash keeps both clips (the second gets a suffix).
async function placeNoClobber(part: string, dest: string): Promise<void> {
  try {
    await fsp.link(part, dest);
  } catch (err: any) {
    if (err.code !== "EEXIST") throw err;
    await fsp.link(part, dest.replace(/(\.\w+)$/, `-${process.pid}-${Date.now()}$1`));
  }
  await fsp.unlink(part);
}

let draining = false;
let rerun = false;

/** Move spooled files to the drive. No-op while the drive is unmounted. */
async function drainSpool(): Promise<void> {
  if (draining) {
    rerun = true;
    return;
  }
  draining = true;
  let moved = 0;
  try {
    do {
      rerun = false;
      if (!existsSync(SPOOL_DIR)) break;
      for (const rel of await fsp.readdir(SPOOL_DIR, { recursive: true })) {
        if (!/\.(mp3|json)$/.test(rel)) continue;
        // Per file: the drive can go away mid-drain, and mkdir -p must never
        // recreate its path on the boot disk.
        if (!(await driveMounted())) return;
        const src = join(SPOOL_DIR, rel);
        const dest = join(DEST_DIR, rel);
        await fsp.mkdir(join(dest, ".."), { recursive: true });
        // Copy to a per-process temp name, flush, then rename into place: a
        // `once` process and the daemon can drain together, and a copier killed
        // mid-write must leave a stray .part, never a truncated archive file.
        const part = `${dest}.${process.pid}.part`;
        await fsp.copyFile(src, part);
        await syncPath(part, "r+");
        const [s, d] = await Promise.all([fsp.stat(src), fsp.stat(part)]);
        if (s.size !== d.size) throw new Error(`size mismatch on ${rel}`);
        await placeNoClobber(part, dest);
        // Best effort: some filesystems refuse fsync on a directory.
        await syncPath(join(dest, ".."), "r").catch(() => {});
        await fsp.unlink(src);
        moved++;
      }
    } while (rerun);
  } catch (err: any) {
    log("audio", `Archive drain stopped after ${moved} file(s): ${err.message}`);
  } finally {
    draining = false;
    if (moved) log("audio", `Archived ${moved} file(s) to ${DEST_DIR}`);
  }
}
