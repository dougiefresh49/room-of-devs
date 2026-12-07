import { createHash } from "crypto";
import { log } from "./logger.js";
import { readT3Origin, validateT3Origin } from "./t3-reply.js";

/**
 * Admit a mobile request whose browser carries a valid T3 Code session cookie
 * (#72). Cookies ignore ports, so a phone browser paired with T3 sends T3's
 * cookie to the daemon too; T3's own `GET /api/auth/session` says whether it
 * is still valid. Revoking the session in T3 locks Room out within PASS_TTL_MS.
 */

// T3 names it t3_session, t3_session_<port>, t3_session_<hash> or t3_session_<port>_<hash>.
const T3_COOKIE_NAME = /^t3_session(_[A-Za-z0-9]+)*$/;
const REQUIRED_SCOPE = "orchestration:read";
const CHECK_TIMEOUT_MS = 2_000;
const PASS_TTL_MS = 30_000;
const FAIL_TTL_MS = 5_000;
const CACHE_MAX = 64;
const ERROR_LOG_INTERVAL_MS = 60_000;

export type T3BrowserAuth = { key: string } | null;

const cache = new Map<string, { verdict: T3BrowserAuth; expiresAt: number }>();
const inFlight = new Map<string, Promise<T3BrowserAuth>>();
let lastErrorLogAt = 0;

/** Only T3 session cookies, re-serialized; never the rest of the header. */
function t3SessionCookies(header: string | undefined): string | null {
  if (!header) return null;
  const kept: string[] = [];
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (value && T3_COOKIE_NAME.test(name)) kept.push(`${name}=${value}`);
  }
  return kept.length ? kept.join("; ") : null;
}

// Never include a cookie value here, not even a prefix.
function logCheckError(reason: string): void {
  const now = Date.now();
  if (now - lastErrorLogAt < ERROR_LOG_INTERVAL_MS) return;
  lastErrorLogAt = now;
  log("t3-browser-auth", `T3 session check failed (${reason}); T3-cookie requests get 401`);
}

function remember(hash: string, verdict: T3BrowserAuth): void {
  const now = Date.now();
  cache.set(hash, { verdict, expiresAt: now + (verdict ? PASS_TTL_MS : FAIL_TTL_MS) });
  if (cache.size <= CACHE_MAX) return;
  for (const [k, v] of cache) if (v.expiresAt <= now) cache.delete(k);
  // Still full of live entries: drop the oldest (Map keeps insertion order).
  for (const k of cache.keys()) {
    if (cache.size <= CACHE_MAX) break;
    cache.delete(k);
  }
}

async function askT3(origin: string, cookie: string, hash: string): Promise<T3BrowserAuth> {
  let response: Response;
  try {
    response = await fetch(`${origin}/api/auth/session`, {
      method: "GET",
      headers: { Cookie: cookie, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name;
    logCheckError(name === "TimeoutError" ? "timeout" : "unreachable");
    return null;
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!(response.headers.get("content-type") ?? "").includes("application/json")) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const session = body as { authenticated?: unknown; scopes?: unknown; sessionId?: unknown };
  if (session.authenticated !== true) return null;
  if (!Array.isArray(session.scopes) || !session.scopes.includes(REQUIRED_SCOPE)) return null;
  const sessionId =
    typeof session.sessionId === "string" && session.sessionId ? session.sessionId : hash;
  return { key: `t3:${sessionId}` };
}

/**
 * Resolve the request's T3 session cookies against T3. Returns the rate-limit
 * key on a pass, null otherwise (fail closed). `origin` is for tests; it is
 * still held to the loopback-only rule.
 */
export async function t3BrowserAuth(
  cookieHeader: string | undefined,
  origin?: string,
): Promise<T3BrowserAuth> {
  const cookie = t3SessionCookies(cookieHeader);
  if (!cookie) return null;
  const hash = createHash("sha256").update(cookie).digest("hex");

  const hit = cache.get(hash);
  if (hit && hit.expiresAt > Date.now()) return hit.verdict;
  const pending = inFlight.get(hash);
  if (pending) return pending;

  const target = origin === undefined ? readT3Origin() : validateT3Origin(origin);
  if (!target) {
    logCheckError("no loopback T3 origin in server-runtime.json");
    remember(hash, null);
    return null;
  }

  const check = askT3(target, cookie, hash)
    .catch(() => null)
    .then((verdict) => {
      remember(hash, verdict);
      return verdict;
    })
    .finally(() => inFlight.delete(hash));
  inFlight.set(hash, check);
  return check;
}
