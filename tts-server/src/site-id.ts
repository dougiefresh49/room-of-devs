import { createHash } from "crypto";

// Site cards (#204): a local tool or page that POSTs text to /say. The id is
// "site-" plus 7 hex chars, exactly 12 chars, so the `-cc-<first 12>` queue
// suffix every hand-raise and grant path keys on is unique per site. Claude
// session ids are UUIDs (hex), so the "site-" prefix can never collide.

const SITE_ID_RE = /^site-[0-9a-f]{7}$/;

export function isSiteSessionId(sessionId: string | null | undefined): boolean {
  return !!sessionId && SITE_ID_RE.test(sessionId);
}

/** Stable id for a site name; case and surrounding space don't make a new card. */
export function siteSessionId(siteName: string): string {
  const key = siteName.trim().toLowerCase();
  return `site-${createHash("sha256").update(key).digest("hex").slice(0, 7)}`;
}
