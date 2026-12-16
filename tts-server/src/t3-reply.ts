import { randomUUID } from "crypto";
import { lstatSync, readFileSync } from "fs";
import { isIP } from "net";
import { homedir } from "os";
import { join } from "path";
import { TTS_DIR } from "./config.js";
import { log } from "./logger.js";
import { t3ThreadIdForSession } from "./t3-thread-state.js";

const T3_RUNTIME_PATH = join(homedir(), ".t3", "userdata", "server-runtime.json");
const T3_BEARER_PATH = join(TTS_DIR, "secrets", "t3-bearer");
export const T3_AUTH_REV_PATH = join(TTS_DIR, ".t3-auth-rev");

const BEARER_CACHE_MS = 2_000;
const TOTAL_TIMEOUT_MS = 6_800;
const EXPIRY_WARNING_MS = 3 * 24 * 60 * 60 * 1000;
const EXPIRY_WARNING_RATE_MS = 6 * 60 * 60 * 1000;
const REQUIRED_SCOPES = ["orchestration:read", "orchestration:operate"] as const;

export type T3ReplyFailureCode =
  | "not_provisioned"
  | "auth_expired"
  | "t3_unreachable"
  | "thread_missing"
  | "dispatch_rejected"
  | "t3_timeout";

export type T3ReplyResult =
  | { ok: true; sequence: number }
  // `ambiguous` = the dispatch request may have been accepted (network/timeout
  // at or after the send), so T3 might still run the turn. The caller MUST keep
  // the phone-ack marker in that case, or the turn's UserPromptSubmit bills a
  // dynamic voice response.
  | { ok: false; code: T3ReplyFailureCode; ambiguous: boolean };

export interface T3ReplyAttachment {
  type: "image";
  name: string;
  mimeType: `image/${string}`;
  sizeBytes: number;
  dataUrl: string;
}

interface BearerCache {
  at: number;
  token: string | null;
  state: { present: boolean; expMs: number | null };
}

let bearerCache: BearerCache | null = null;
let lastExpiryWarningAt = 0;

function decodedExpiryMs(token: string): number | null {
  // T3's session token is `base64url(claims).base64url(sig)` (claims in
  // segment 0), but decode format-agnostically: scan every "."-segment for the
  // one that base64url-decodes to a JSON object carrying a numeric `exp`. This
  // survives both that 2-part shape and a standard 3-part JWT (payload in
  // segment 1) without guessing wrong and reading expiry as null forever.
  for (const segment of token.split(".")) {
    if (!segment) continue;
    try {
      const decoded = JSON.parse(Buffer.from(segment, "base64url").toString("utf-8")) as {
        exp?: unknown;
      };
      if (
        decoded &&
        typeof decoded === "object" &&
        typeof decoded.exp === "number" &&
        Number.isFinite(decoded.exp) &&
        decoded.exp > 0
      ) {
        // T3 currently signs millisecond timestamps; accepting standard JWT
        // seconds keeps local expiry checks fail-safe across an additive drift.
        return decoded.exp < 1_000_000_000_000 ? decoded.exp * 1000 : decoded.exp;
      }
    } catch {
      /* not this segment */
    }
  }
  return null;
}

function loadBearer(): BearerCache {
  const now = Date.now();
  if (bearerCache && now - bearerCache.at < BEARER_CACHE_MS) return bearerCache;

  let token: string | null = null;
  let present = false;
  let expMs: number | null = null;
  try {
    const stat = lstatSync(T3_BEARER_PATH);
    const ownerUid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (!stat.isFile() || stat.uid !== ownerUid || (stat.mode & 0o777) !== 0o600) {
      throw new Error("unsafe bearer file");
    }
    const value = readFileSync(T3_BEARER_PATH, "utf-8").trim();
    if (!value || /\s/.test(value)) throw new Error("invalid bearer file");
    token = value;
    present = true;
    expMs = decodedExpiryMs(value);
  } catch {
    token = null;
  }

  bearerCache = { at: now, token, state: { present, expMs } };
  return bearerCache;
}

export function invalidateT3BearerCache(): void {
  bearerCache = null;
}

export function t3BearerState(): { present: boolean; expMs: number | null } {
  const state = loadBearer().state;
  return { ...state };
}

export function t3ReplyProvisioned(): boolean {
  const { present, expMs } = t3BearerState();
  return present && expMs !== null && expMs > Date.now();
}

/** Return a normalized origin only for an HTTP loopback IP literal. */
export function validateT3Origin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "http:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const family = isIP(hostname);
    if (family === 4 && hostname.split(".")[0] === "127") return url.origin;
    if (family === 6 && hostname === "::1") return url.origin;
    return null;
  } catch {
    return null;
  }
}

export function readT3Origin(): string | null {
  try {
    const runtime = JSON.parse(readFileSync(T3_RUNTIME_PATH, "utf-8")) as {
      origin?: unknown;
      pid?: unknown;
    };
    // A descriptor left behind by a crashed T3 names a port anyone may now
    // hold, so only trust it while its own process is alive (#72).
    if (typeof runtime.pid !== "number" || !Number.isSafeInteger(runtime.pid) || runtime.pid <= 1)
      return null;
    process.kill(runtime.pid, 0);
    return validateT3Origin(runtime.origin);
  } catch {
    return null;
  }
}

class ReplyFailure {
  constructor(
    readonly code: T3ReplyFailureCode,
    readonly retryable = false,
    // The dispatch request may already have reached T3 (turn possibly running).
    readonly ambiguous = false,
  ) {}
}

// T3's v2 orchestration protocol: the thread-detail GET needs the header, and
// dispatch is Effect RPC over `/ws` (JSON text frames). Request frame:
// {_tag:"Request", id, tag, payload, headers:[]}; reply:
// {_tag:"Exit", requestId, exit:{_tag:"Success", value} | {_tag:"Failure", cause:[...]}}.
// Other frames (the server's {_tag:"Pong"} heartbeat) are skipped.
const ORCHESTRATION_PROTOCOL = "2";

interface RpcSocket {
  /** Resolve with the request's success value; `dispatch` marks a post-send failure ambiguous. */
  call(tag: string, payload: unknown, dispatch: boolean): Promise<unknown>;
  close(): void;
}

async function openRpcSocket(
  origin: string,
  ticket: string,
  signal: AbortSignal,
): Promise<RpcSocket> {
  if (signal.aborted) throw new ReplyFailure("t3_timeout");
  const url = new URL("/ws", origin);
  url.protocol = "ws:";
  url.searchParams.set("orchestrationProtocol", ORCHESTRATION_PROTOCOL);
  url.searchParams.set("wsTicket", ticket);
  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch {
    throw new ReplyFailure("t3_unreachable"); // no socket, so no frame ever left
  }
  ws.binaryType = "arraybuffer";
  const pending = new Map<
    string,
    { resolve(exit: unknown): void; reject(f: ReplyFailure): void }
  >();
  let rejectOpen: (f: ReplyFailure) => void = () => {};
  // Abort settles everything at once rather than waiting on a close handshake.
  const failAll = () => {
    const code = signal.aborted ? "t3_timeout" : "t3_unreachable";
    rejectOpen(new ReplyFailure(code, !signal.aborted)); // no-op once open
    for (const waiter of pending.values()) waiter.reject(new ReplyFailure(code));
    pending.clear();
  };
  const onAbort = () => {
    failAll();
    ws.close();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  // Some Node builds emit `error` with no `close` on a failed upgrade, so
  // either event settles the socket. Never call ws.close() from here: on a
  // CONNECTING socket it re-emits `error` synchronously and recurses.
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    signal.removeEventListener("abort", onAbort);
    failAll();
  };
  ws.addEventListener("close", settle);
  ws.addEventListener("error", settle);
  ws.addEventListener("message", (event) => {
    let frames: unknown;
    try {
      const raw =
        typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf-8");
      frames = JSON.parse(raw);
    } catch {
      return; // unattributable; a dispatch waiting on it ends ambiguous at close/timeout
    }
    for (const frame of Array.isArray(frames) ? frames : [frames]) {
      const { _tag, requestId, exit } = (frame ?? {}) as {
        _tag?: unknown;
        requestId?: unknown;
        exit?: unknown;
      };
      if (_tag === "Defect") ws.close();
      const waiter =
        _tag === "Exit" && typeof requestId === "string" ? pending.get(requestId) : undefined;
      if (waiter) {
        pending.delete(requestId as string);
        waiter.resolve(exit);
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    rejectOpen = reject;
    ws.addEventListener("open", () => resolve(), { once: true });
  });

  let nextId = 1;
  return {
    close: () => ws.close(),
    call: async (tag, payload, dispatch) => {
      const id = String(nextId++);
      // A socket that is not OPEN drops the frame silently: it never left.
      if (ws.readyState !== WebSocket.OPEN || signal.aborted) {
        throw new ReplyFailure(signal.aborted ? "t3_timeout" : "t3_unreachable");
      }
      const exit = await new Promise<unknown>((resolve, reject) => {
        pending.set(id, {
          resolve,
          reject: (f) => reject(new ReplyFailure(f.code, false, dispatch)),
        });
        ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      });
      const { _tag, value, cause } = (exit ?? {}) as {
        _tag?: unknown;
        value?: unknown;
        cause?: unknown;
      };
      if (_tag === "Success") return value;
      const causes = Array.isArray(cause)
        ? (cause as { _tag?: unknown; error?: { _tag?: unknown } }[])
        : [];
      if (causes.some((c) => c?.error?._tag === "EnvironmentAuthorizationError")) {
        invalidateT3BearerCache();
        throw new ReplyFailure("auth_expired");
      }
      // Any non-Success exit after the dispatch frame left stays ambiguous:
      // T3 can commit the turn and still return a typed Fail from a later
      // step, so a Fail does not prove the turn never started.
      throw new ReplyFailure("dispatch_rejected", false, dispatch);
    },
  };
}

function authFailure(response: Response): void {
  if (response.status === 401 || response.status === 403) {
    invalidateT3BearerCache();
    throw new ReplyFailure("auth_expired");
  }
}

async function request(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: "error", signal });
  } catch {
    if (signal.aborted) throw new ReplyFailure("t3_timeout");
    throw new ReplyFailure("t3_unreachable", true);
  }
}

async function responseJson(
  response: Response,
  signal: AbortSignal,
  invalidCode: T3ReplyFailureCode,
): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    if (signal.aborted) throw new ReplyFailure("t3_timeout");
    throw new ReplyFailure(invalidCode);
  }
}

function scopesFromSession(raw: unknown): string[] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const session = raw as { authenticated?: unknown; scopes?: unknown; session?: unknown };
  if (session.authenticated !== true) return null;
  if (Array.isArray(session.scopes) && session.scopes.every((scope) => typeof scope === "string")) {
    return session.scopes;
  }
  if (session.session && typeof session.session === "object" && !Array.isArray(session.session)) {
    const scopes = (session.session as { scopes?: unknown }).scopes;
    if (Array.isArray(scopes) && scopes.every((scope) => typeof scope === "string")) return scopes;
  }
  return null;
}

async function sendAttempt(
  origin: string,
  token: string,
  threadId: string,
  text: string,
  attachments: readonly T3ReplyAttachment[],
  commandId: string,
  messageId: string,
  signal: AbortSignal,
): Promise<{ ok: true; sequence: number }> {
  // Deliberately unauthenticated: a stale/malicious runtime descriptor never
  // gets a bearer until it has passed validation and answered the probe.
  const probe = await request(`${origin}/.well-known/t3/environment`, { method: "GET" }, signal);
  if (!probe.ok) throw new ReplyFailure("t3_unreachable", true);

  const auth = await request(
    `${origin}/api/auth/session`,
    { method: "GET", headers: { Authorization: `Bearer ${token}` } },
    signal,
  );
  authFailure(auth);
  if (!auth.ok) throw new ReplyFailure("t3_unreachable", auth.status >= 500);
  const authBody = await responseJson(auth, signal, "dispatch_rejected");
  const scopes = scopesFromSession(authBody);
  if (!scopes || REQUIRED_SCOPES.some((scope) => !scopes.includes(scope))) {
    throw new ReplyFailure("dispatch_rejected");
  }

  const detail = await request(
    `${origin}/api/orchestration/threads/${encodeURIComponent(threadId)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "x-t3-orchestration-protocol": ORCHESTRATION_PROTOCOL,
      },
    },
    signal,
  );
  authFailure(detail);
  if (detail.status === 404) throw new ReplyFailure("thread_missing");
  if (!detail.ok) throw new ReplyFailure("t3_unreachable", detail.status >= 500);
  const detailBody = await responseJson(detail, signal, "thread_missing");
  const thread = (detailBody as { projection?: { thread?: unknown } } | null)?.projection?.thread;
  if (!thread || typeof thread !== "object" || Array.isArray(thread)) {
    throw new ReplyFailure("thread_missing");
  }

  const mint = await request(
    `${origin}/api/auth/websocket-ticket/rpc`,
    { method: "POST", headers: { Authorization: `Bearer ${token}` } },
    signal,
  );
  authFailure(mint);
  if (!mint.ok) throw new ReplyFailure("t3_unreachable", mint.status >= 500);
  const ticket = (
    (await responseJson(mint, signal, "t3_unreachable")) as { ticket?: unknown } | null
  )?.ticket;
  if (typeof ticket !== "string" || !ticket) throw new ReplyFailure("t3_unreachable");

  const socket = await openRpcSocket(origin, ticket, signal);
  try {
    // Images are stored first (as T3's own client does); dispatch takes the ids.
    let stored: unknown = [];
    if (attachments.length > 0) {
      const persisted = await socket.call(
        "assets.persistChatAttachments",
        { threadId, messageId, attachments },
        false,
      );
      stored = (persisted as { attachments?: unknown } | null)?.attachments;
      if (!Array.isArray(stored) || stored.length !== attachments.length) {
        throw new ReplyFailure("dispatch_rejected");
      }
    }
    // From the moment this frame is sent the turn may start: a timeout, close
    // or any non-Success exit is AMBIGUOUS (an auth refusal aside, checked first).
    const result = await socket.call(
      "orchestration.dispatchCommand",
      {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        text,
        attachments: stored,
        createdBy: "user",
        creationSource: "mobile",
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
      },
      true,
    );
    const sequence = (result as { sequence?: unknown } | null)?.sequence;
    if (typeof sequence !== "number" || !Number.isFinite(sequence)) {
      // Success exit without a sequence: possibly accepted, never retried.
      throw new ReplyFailure("dispatch_rejected", false, true);
    }
    return { ok: true, sequence };
  } finally {
    socket.close();
  }
}

/** Send one user turn into the T3 thread. Never throws or exposes response text. */
/** Reply into a Claude SDK card's T3 thread, resolved from its session id. */
export function sendT3Reply(
  claudeSessionId: string,
  text: string,
  attachments: readonly T3ReplyAttachment[] = [],
): Promise<T3ReplyResult> {
  return sendT3ReplyTo(() => t3ThreadIdForSession(claudeSessionId), text, attachments);
}

/** Reply into a T3 thread by id: a provider thread's card (#224). */
export function sendT3ReplyToThread(
  threadId: string,
  text: string,
  attachments: readonly T3ReplyAttachment[] = [],
): Promise<T3ReplyResult> {
  return sendT3ReplyTo(() => threadId, text, attachments);
}

async function sendT3ReplyTo(
  resolveThread: () => string | null,
  text: string,
  attachments: readonly T3ReplyAttachment[],
): Promise<T3ReplyResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TOTAL_TIMEOUT_MS);
  timeout.unref?.();
  try {
    const bearer = loadBearer();
    if (!bearer.state.present || !bearer.token || bearer.state.expMs === null) {
      return { ok: false, code: "not_provisioned", ambiguous: false };
    }
    if (bearer.state.expMs <= Date.now()) {
      return { ok: false, code: "auth_expired", ambiguous: false };
    }
    if (
      bearer.state.expMs - Date.now() < EXPIRY_WARNING_MS &&
      Date.now() - lastExpiryWarningAt > EXPIRY_WARNING_RATE_MS
    ) {
      lastExpiryWarningAt = Date.now();
      log("t3-reply", "T3 reply bearer expires in under 3 days; re-run provisioning");
    }

    // All of these fail BEFORE any dispatch request — never ambiguous.
    const threadId = resolveThread();
    if (!threadId) return { ok: false, code: "thread_missing", ambiguous: false };
    const origin = readT3Origin();
    if (!origin) return { ok: false, code: "t3_unreachable", ambiguous: false };
    if (controller.signal.aborted) return { ok: false, code: "t3_timeout", ambiguous: false };

    const commandId = `turn-start-${randomUUID()}`;
    const messageId = `message-${randomUUID()}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await sendAttempt(
          origin,
          bearer.token,
          threadId,
          text,
          attachments,
          commandId,
          messageId,
          controller.signal,
        );
      } catch (failure) {
        if (failure instanceof ReplyFailure) {
          if (failure.retryable && attempt === 0 && !controller.signal.aborted) continue;
          return { ok: false, code: failure.code, ambiguous: failure.ambiguous };
        }
        // An unexpected throw after the dispatch phase can't be proven safe.
        return {
          ok: false,
          code: controller.signal.aborted ? "t3_timeout" : "t3_unreachable",
          ambiguous: true,
        };
      }
    }
    return { ok: false, code: "t3_unreachable", ambiguous: false };
  } finally {
    clearTimeout(timeout);
  }
}
