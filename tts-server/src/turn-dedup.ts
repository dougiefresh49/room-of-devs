import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { createHash } from "crypto";
import { TTS_DIR } from "./config.js";
import { log } from "./logger.js";

// Per-turn dedup for spoken updates, shared by ingest (the Stop hook and a
// settled T3 thread's SessionEnd, #102) and the Settled tab's "Play latest"
// (#166), so one turn is queued once whichever path gets there first.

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

/**
 * Run `decide` under this turn's claim: an O_EXCL file named by the text's
 * hash, keyed by session so two sessions finishing with the same text
 * ("Done.") don't collide. `decide` gets how long ago the session's last
 * recorded turn was recorded when it is this same turn (else null); when it
 * returns true, this turn becomes the session's last. Returns null when
 * another writer holds the claim (never taken over: no stale-lock race, fail
 * closed), else what `decide` returned.
 */
export function withTurnClaim(
  text: string,
  shortSession: string,
  decide: (sameTurnAgeMs: number | null) => boolean,
): boolean | null {
  const dedupFile = join(TTS_DIR, `.last_cc_hash_${shortSession}`);
  // Whitespace-blind: T3's stored message and the transcript's joined text
  // blocks are the same turn with different spacing (#166).
  const hash = createHash("md5").update(text.replace(/\s+/g, "")).digest("hex").slice(0, 12);
  const claim = join(TTS_DIR, `.cc_claim_${shortSession}_${hash}`);
  try {
    closeSync(openSync(claim, "wx"));
  } catch (err: any) {
    log("ingest", `Turn already claimed by another ingest (${err?.code ?? err}), skipping`);
    return null;
  }
  try {
    sweepStaleClaims(shortSession, hash);
    let sameTurnAgeMs: number | null = null;
    try {
      if (existsSync(dedupFile) && readFileSync(dedupFile, "utf-8").trim() === hash) {
        sameTurnAgeMs = Date.now() - statSync(dedupFile).mtimeMs;
      }
    } catch {}
    if (!decide(sameTurnAgeMs)) return false;
    writeFileSync(dedupFile, hash);
    return true;
  } finally {
    try {
      unlinkSync(claim);
    } catch {}
  }
}

/**
 * Ingest's check. The Stop hook and a settled T3 thread's SessionEnd can
 * ingest the same turn at once (#102): only the claim holder may queue it,
 * and it re-reads the last hash after claiming, so a turn another ingest
 * already finished is caught too.
 */
export function isDuplicate(text: string, shortSession: string): boolean {
  return withTurnClaim(text, shortSession, (sameTurnAgeMs) => sameTurnAgeMs === null) !== true;
}
