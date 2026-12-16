/**
 * Cards for T3 threads on other providers (codex, antigravity, cursor): their
 * session ids and the polled rows they are built from (#208, #224).
 *
 * The id is `t3:<8 hex of sha1(threadId)>:<threadId>`. The queue, the dedup
 * hash and every `-cc-<short>` lookup key on a session's first 12 chars, and
 * T3 ids share long prefixes (`mcp:launch:…`, `thread:delegated-task:…`), so
 * the hash makes those 12 chars unique per thread.
 */
import { createHash } from "crypto";
import { t3ProviderThreads, type T3ProviderThread } from "./t3-thread-state.js";

export const PROVIDER_CARD_PREFIX = "t3:";

export function providerCardId(threadId: string): string {
  const hash = createHash("sha1").update(threadId).digest("hex").slice(0, 8);
  return `${PROVIDER_CARD_PREFIX}${hash}:${threadId}`;
}

/** The T3 thread id behind a provider card id; null for any other id. */
export function providerThreadIdOf(sessionId: string): string | null {
  const m = /^t3:[0-9a-f]{8}:(.+)$/.exec(sessionId);
  return m && providerCardId(m[1]) === sessionId ? m[1] : null;
}

export function isProviderSession(sessionId: string): boolean {
  return providerThreadIdOf(sessionId) !== null;
}

let rows: T3ProviderThread[] | null = null;
let rowsAt = 0;

/** Re-read T3's store. A failed read (locked, timeout) keeps the last rows. */
export function pollProviderRows(): T3ProviderThread[] | null {
  const next = t3ProviderThreads();
  rowsAt = Date.now();
  if (next) rows = next;
  return next;
}

/** The last polled rows; re-read when older than `maxAgeMs` (no poll running). */
export function providerRows(maxAgeMs: number): T3ProviderThread[] {
  if (Date.now() - rowsAt > maxAgeMs) pollProviderRows();
  return rows ?? [];
}

/** True once a read has succeeded, so "no row" means the thread is gone. */
export function providerRowsLoaded(): boolean {
  return rows !== null;
}

/** The polled row for a provider card, or null. A process with no poll
 *  running (`index.ts once` for a grant or a Play) reads T3 once here. */
export function providerRowFor(sessionId: string): T3ProviderThread | null {
  const threadId = providerThreadIdOf(sessionId);
  if (!threadId) return null;
  if (!rows) pollProviderRows();
  if (!rows) return null;
  return rows.find((r) => r.threadId === threadId) ?? null;
}
