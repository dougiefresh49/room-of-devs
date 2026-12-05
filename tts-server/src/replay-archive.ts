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

/** Spool one finished replay (replayDir/filename + its sidecar) if its character is archived. */
export function archiveReplay(replayDir: string, filename: string, meta?: ReplayMeta): void {
  const folder = meta?.character ? ARCHIVED[meta.character] : undefined;
  if (!folder) return;
  try {
    // filename is `<iso-ts>_<label>.mp3`; the timestamp alone names the archive copy.
    const stamp = filename.split("_")[0];
    const dir = join(SPOOL_DIR, folder, stamp.slice(0, 7));
    mkdirSync(dir, { recursive: true });
    linkSync(join(replayDir, filename), join(dir, `${stamp}.mp3`));
    const sidecar = join(replayDir, filename.replace(/\.mp3$/, ".json"));
    if (existsSync(sidecar)) copyFileSync(sidecar, join(dir, `${stamp}.json`));
  } catch (err: any) {
    log("audio", `Archive spool failed for ${filename}: ${err.message}`);
  }
  void drainSpool();
}

let draining = false;

/** Move spooled files to the drive. No-op while the drive is unmounted. */
export async function drainSpool(): Promise<void> {
  // Check the drive's own folder: mkdir under an unmounted /Volumes path
  // would quietly create it on the boot disk.
  if (draining || !existsSync(DRIVE_MEDIA) || !existsSync(SPOOL_DIR)) return;
  draining = true;
  let moved = 0;
  try {
    for (const rel of await fsp.readdir(SPOOL_DIR, { recursive: true })) {
      if (!/\.(mp3|json)$/.test(rel)) continue;
      const src = join(SPOOL_DIR, rel);
      const dest = join(DEST_DIR, rel);
      await fsp.mkdir(join(dest, ".."), { recursive: true });
      await fsp.copyFile(src, dest);
      await fsp.unlink(src);
      moved++;
    }
    if (moved) log("audio", `Archived ${moved} file(s) to ${DEST_DIR}`);
  } catch (err: any) {
    log("audio", `Archive drain stopped after ${moved} file(s): ${err.message}`);
  } finally {
    draining = false;
  }
}
