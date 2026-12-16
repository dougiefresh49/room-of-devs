import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { randomBytes, timingSafeEqual } from "crypto";
import {
  chmodSync,
  createReadStream,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "fs";
import { networkInterfaces } from "os";
import { basename, dirname, join, resolve, sep } from "path";
import { fileURLToPath } from "url";
import { loadConfig, TTS_DIR, PHRASES_DIR } from "./config.js";
import { effectiveSessionVoices } from "./session-voice.js";
import { projectVoicesPayload } from "./services/project-voices.js";
import { CHARACTERS_PATH } from "./characters-path.js";
import { buildPanelSnapshot, subscribe } from "./state-watch.js";
import { providerThreadIdOf } from "./t3-provider.js";
import {
  dispatchPanelAction,
  handleReplyAction,
  isMobileActionType,
  onNotice,
} from "./services/commands.js";
import { pickerPayload } from "./session-catalog.js";
import { log } from "./logger.js";
import { t3BrowserAuth } from "./t3-browser-auth.js";
import { tailnetIPv4, tailnetOwner } from "./tailscale-identity.js";
import { handleSay, siteOriginAllowed, siteThread } from "./site-say.js";
import { isSiteSessionId } from "./site-id.js";
import { t3Thread, tailMessages, transcriptThread } from "./services/transcript.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** Built mobile Vite SPA. */
const MOBILE_DIST_DIR = join(__dirname, "..", "mobile-dist");
const COOKIE_NAME = "mobile_token";
const HEARTBEAT_MS = 25_000;
/** Slow-loris guards — every real request is fully received in milliseconds. */
const HEADERS_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** POST /action budget per token (naive fixed window, no dependency). */
const ACTION_WINDOW_MS = 10_000;
const ACTION_MAX_PER_WINDOW = 20;

/** True when mobile-dist/index.html is present; set once at startup. */
let mobileDistReady = false;

function tokenPath(): string {
  return join(TTS_DIR, "mobile_token");
}
function replayDir(): string {
  return join(TTS_DIR, "replay");
}

/** One http.Server per bound address (Node binds a single address each). */
let httpServers: Server[] = [];
let token = "";
/** The tailnet address the room is bound to; one of the Host values it answers. */
let boundTailnetIp: string | null = null;
const sseUnsubs = new Set<() => void>();
/** Live SSE response streams — used to push typed notice events. */
const sseClients = new Set<ServerResponse>();
let noticeUnsub: (() => void) | null = null;

function safe(fn: () => void): void {
  try {
    fn();
  } catch (err: any) {
    log("mobile-http", `handler error: ${err?.message ?? err}`);
  }
}

function writeSse(res: ServerResponse, payload: unknown): void {
  try {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch {
    /* client gone */
  }
}

function broadcastSseNotice(message: string): void {
  const payload = { type: "notice", message };
  for (const res of sseClients) writeSse(res, payload);
}

function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Generate-if-absent mobile token and persist it across daemon restarts (#72).
 * Rotation is explicit only: `scripts/mobile_url.sh --rotate` (then restart
 * if a daemon is already holding the previous value in memory).
 */
function loadOrCreateToken(): string {
  const path = tokenPath();
  try {
    if (existsSync(path)) {
      const existing = readFileSync(path, "utf-8").trim();
      if (existing) return existing;
    }
  } catch {
    /* recreate below */
  }
  const t = randomBytes(16).toString("hex");
  writeFileSync(path, `${t}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return t;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function extractToken(req: IncomingMessage, url: URL): string | null {
  const q = url.searchParams.get("t");
  if (q) return q;
  const cookies = parseCookies(req.headers.cookie);
  return cookies[COOKIE_NAME] ?? null;
}

/** True when the request has no Origin header or its host matches Host. */
function sameOriginOrNone(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
/** Set by a proxy (tailscale serve on :8785 among them); such a request is never local. */
const PROXY_HEADERS = ["tailscale-user-login", "x-forwarded-for", "forwarded", "x-forwarded-host"];

/** The Host header's hostname, lowercased; null when absent or unparsable. */
function requestHostname(req: IncomingMessage): string | null {
  const host = req.headers.host;
  if (!host) return null;
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function allowedHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname) || (!!boundTailnetIp && hostname === boundTailnetIp);
}

/** This Mac, directly: a loopback socket, a loopback Host, and no proxy headers. */
function isLocalRequest(req: IncomingMessage, hostname: string): boolean {
  if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? "")) return false;
  if (!LOOPBACK_HOSTNAMES.has(hostname)) return false;
  return PROXY_HEADERS.every((h) => req.headers[h] === undefined);
}

function setAuthCookie(res: ServerResponse, t: string): void {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=${t}; HttpOnly; SameSite=Strict; Path=/`);
}

function unauthorized(res: ServerResponse): void {
  res.writeHead(401);
  res.end();
}

/**
 * Tailscale's IPv4 always lives in the CGNAT range 100.64.0.0/10, so a scan of
 * the local interfaces identifies the tailnet address without shelling out to
 * the tailscale CLI. Binding this (plus loopback) instead of 0.0.0.0 keeps the
 * room off every café/hotel LAN the Mac ever joins.
 */
function tailscaleIPv4(): string | null {
  for (const infos of Object.values(networkInterfaces())) {
    for (const info of infos ?? []) {
      const family = info.family as string | number;
      if (family !== "IPv4" && family !== 4) continue;
      if (info.internal) continue;
      const octets = info.address.split(".");
      if (octets.length !== 4 || octets[0] !== "100") continue;
      const second = Number(octets[1]);
      // 100.64.0.0/10 → second octet 64…127.
      if (Number.isInteger(second) && second >= 64 && second <= 127) {
        return info.address;
      }
    }
  }
  return null;
}

function resolveAvatarsRoot(): string {
  const repo = resolve(__dirname, "..", "..", "panel", "public", "avatars");
  if (existsSync(repo)) return repo;
  return join(TTS_DIR, "mobile-assets", "avatars");
}

/** Resolve a relative path under root; reject traversal. */
function safePathUnder(root: string, rel: string): string | null {
  if (!rel || rel.includes("\0") || rel.includes("..")) return null;
  const cleaned = rel.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!cleaned || cleaned.split("/").some((p) => p === ".." || p === "")) {
    return null;
  }
  const resolved = resolve(root, cleaned);
  const rootResolved = resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + sep)) {
    return null;
  }
  return resolved;
}

class BodyTooLarge extends Error {}

/** `maxBytes`: reject (and stop buffering) a body past this size. */
function readBody(req: IncomingMessage, maxBytes = Infinity): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += buf.length;
      if (size > maxBytes) {
        // Drain the rest unread so the 413 still reaches the caller.
        req.removeAllListeners("data");
        req.resume();
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  res.end(data);
}

// Transcript parsing lives in the transcript service now (bounded reads,
// projection-aware) — this file only serves the result.

interface ReplayListEntry {
  file: string;
  sessionId?: string;
  sessionName?: string;
  character?: string;
  title?: string;
  textPreview?: string;
  spokenText?: string;
  rawText?: string;
  alignment?: unknown;
  playbackRate?: number;
  kind?: string;
  timestamp?: string;
}

function listReplays(): ReplayListEntry[] {
  const dir = replayDir();
  if (!existsSync(dir)) return [];
  const entries: ReplayListEntry[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".mp3")) continue;
    const sidecar = join(dir, f.replace(/\.mp3$/, ".json"));
    let meta: Record<string, unknown> = {};
    if (existsSync(sidecar)) {
      try {
        meta = JSON.parse(readFileSync(sidecar, "utf-8"));
      } catch {
        /* empty meta */
      }
    }
    entries.push({
      file: f,
      sessionId: typeof meta.sessionId === "string" ? meta.sessionId : undefined,
      sessionName: typeof meta.sessionName === "string" ? meta.sessionName : undefined,
      character: typeof meta.character === "string" ? meta.character : undefined,
      title: typeof meta.title === "string" ? meta.title : undefined,
      textPreview: typeof meta.textPreview === "string" ? meta.textPreview : undefined,
      spokenText: typeof meta.spokenText === "string" ? meta.spokenText : undefined,
      // The agent's original message (pre-Gemini) — the Message tab shows
      // this, not the character transcript.
      rawText: typeof meta.rawText === "string" ? meta.rawText : undefined,
      alignment: meta.alignment,
      playbackRate: typeof meta.playbackRate === "number" ? meta.playbackRate : undefined,
      kind: typeof meta.kind === "string" ? meta.kind : undefined,
      timestamp: typeof meta.timestamp === "string" ? meta.timestamp : undefined,
    });
  }
  // Newest first: filenames are ISO-timestamp prefixed.
  entries.sort((a, b) => (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
  return entries;
}

/** Validate a replay-audio path segment; returns the bare filename or null. */
function safeReplayName(raw: string): string | null {
  const name = basename(raw);
  if (
    !name.endsWith(".mp3") ||
    name !== raw ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\")
  ) {
    return null;
  }
  return name;
}

/** Complete replay file: Range-capable serving (iOS needs 206 + lengths to
 *  start promptly and to scrub). */
function serveReplayAudio(req: IncomingMessage, res: ServerResponse, filePath: string): void {
  const size = statSync(filePath).size;
  const range = req.headers.range;
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (m && (m[1] || m[2])) {
    let start = m[1] ? parseInt(m[1], 10) : NaN;
    let end = m[2] ? parseInt(m[2], 10) : size - 1;
    if (!m[1]) {
      // suffix range: last N bytes
      start = Math.max(0, size - parseInt(m[2], 10));
      end = size - 1;
    }
    end = Math.min(end, size - 1);
    if (!Number.isFinite(start) || start < 0 || start > end || start >= size) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "Content-Type": "audio/mpeg",
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": end - start + 1,
      "Cache-Control": "no-cache",
    });
    createReadStream(filePath, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    "Content-Type": "audio/mpeg",
    "Accept-Ranges": "bytes",
    "Content-Length": size,
    "Cache-Control": "no-cache",
  });
  createReadStream(filePath).pipe(res);
}

const LIVE_POLL_MS = 150;
const LIVE_MAX_MS = 10 * 60_000; // safety cap: never tail longer than 10 min

/** Chunked live tail of a growing .part file until it finalizes (rename to
 *  .mp3) or the client disconnects. No Content-Length — radio-stream model. */
async function serveLiveAudio(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  partPath: string,
  from: number,
): Promise<void> {
  res.writeHead(200, {
    "Content-Type": "audio/mpeg",
    "Cache-Control": "no-cache",
  });
  let offset = from;
  let closed = false;
  let activeRead: ReturnType<typeof createReadStream> | null = null;
  const onGone = () => {
    closed = true;
    // A pump paused on backpressure would wait forever for a drain that never
    // comes — tear the read stream down so its promise settles.
    try {
      activeRead?.destroy();
    } catch {
      /* already gone */
    }
  };
  req.on("close", onGone);
  res.on("close", onGone);

  const currentSize = (p: string): number => {
    try {
      return statSync(p).size;
    } catch {
      return -1;
    }
  };
  const pump = (p: string, end: number): Promise<void> =>
    new Promise((done) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        activeRead = null;
        done();
      };
      const rs = createReadStream(p, { start: offset, end: end - 1 });
      activeRead = rs;
      rs.on("data", (c: string | Buffer) => {
        if (closed) {
          rs.destroy();
          finish();
          return;
        }
        offset += c.length;
        if (!res.write(c)) {
          rs.pause();
          res.once("drain", () => rs.resume());
        }
      });
      rs.on("close", finish);
      rs.on("end", finish);
      rs.on("error", finish);
    });

  const deadline = Date.now() + LIVE_MAX_MS;
  while (!closed && Date.now() < deadline) {
    const partSize = currentSize(partPath);
    if (partSize > offset) {
      await pump(partPath, partSize);
      continue;
    }
    if (partSize < 0) {
      // .part gone: finalized (drain the remainder from the final file) or
      // aborted (final missing) — either way this stream is over.
      const finalSize = currentSize(filePath);
      if (finalSize > offset) await pump(filePath, finalSize);
      break;
    }
    await new Promise((r) => setTimeout(r, LIVE_POLL_MS));
  }
  try {
    res.end();
  } catch {
    /* client gone */
  }
}

function contentTypeFor(path: string): string {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js") || path.endsWith(".mjs")) {
    return "text/javascript; charset=utf-8";
  }
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".woff2")) return "font/woff2";
  if (path.endsWith(".map")) return "application/json";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".json")) return "application/json";
  if (path.endsWith(".mp3")) return "audio/mpeg";
  return "application/octet-stream";
}

function serveFile(
  res: ServerResponse,
  filePath: string,
  cacheControl = "public, max-age=3600",
): void {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": contentTypeFor(filePath),
    "Cache-Control": cacheControl,
  });
  createReadStream(filePath).pipe(res);
}

function serveMobileAppMissing(res: ServerResponse): void {
  res.writeHead(503, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  res.end(
    "mobile SPA not installed: packages/mobile/dist missing. " +
      "Build with `pnpm --filter @room/mobile build`, then restart via tts-server.sh.",
  );
}

/**
 * Conservative CSP for the SPA shell. The Vite bundle loads its own hashed
 * JS/CSS from /app/assets (same origin); styles need 'unsafe-inline' because
 * React writes inline style attributes, and media/img allow blob:/data: for
 * the media-session artwork canvas. No external origin is reachable.
 */
const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "font-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** Fixed-window POST /action budget, keyed by the presented token. */
const actionWindows = new Map<string, { start: number; count: number }>();

function actionRateLimited(key: string): boolean {
  const now = Date.now();
  const win = actionWindows.get(key);
  if (!win || now - win.start >= ACTION_WINDOW_MS) {
    actionWindows.set(key, { start: now, count: 1 });
    // Single-token deployment, but don't let a churn of rejected keys grow
    // the map without bound.
    if (actionWindows.size > 64) {
      for (const [k, v] of actionWindows) {
        if (now - v.start >= ACTION_WINDOW_MS) actionWindows.delete(k);
      }
    }
    return false;
  }
  win.count += 1;
  return win.count > ACTION_MAX_PER_WINDOW;
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Applied to every response (writeHead's header object merges on top).
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");

  // Host check on every request: a DNS-rebound page would carry its own
  // hostname here, and must not read the room on the phone's Tailscale login.
  const hostname = requestHostname(req);
  if (!hostname || !allowedHostname(hostname)) {
    sendJson(res, 403, { ok: false, error: "host" });
    return;
  }
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const method = req.method ?? "GET";
  // Site read-aloud (#204): pages on this Mac have no token, and the Mac's own
  // tailnet address is refused below, so /say alone admits this Mac directly.
  const isSay = url.pathname === "/say";

  // 1. The static token, only from this Mac itself (panel, agents' curls).
  // 2. A tailnet peer signed in as this Mac's Tailscale user (#191). Not the
  //    Mac's own tailnet address: OrbStack containers and the Android emulator
  //    on this Mac reach the room from it, and they are not the owner.
  // 3. A T3 Code browser session cookie that T3 itself vouches for (#72).
  // A token on any other request is ignored, not refused, so it falls through.
  const reqToken = isLocalRequest(req, hostname) ? extractToken(req, url) : null;
  let rateKey: string;
  let t3ReadOnly = false;
  if (reqToken && tokensEqual(reqToken, token)) {
    rateKey = reqToken;
    // Seed cookie from a successful ?t= page load (and any authenticated hit).
    if (url.searchParams.has("t")) {
      setAuthCookie(res, token);
    }
  } else if (isSay && isLocalRequest(req, hostname)) {
    rateKey = "local";
  } else {
    const peerIp = tailnetIPv4(req.socket.remoteAddress);
    const owner = peerIp && peerIp !== boundTailnetIp ? await tailnetOwner(peerIp) : null;
    const t3 = owner ? null : await t3BrowserAuth(req.headers.cookie);
    // The client may have gone away (an SSE reconnect) while we checked.
    if (req.destroyed || res.destroyed || res.writableEnded) return;
    const admitted = owner ?? t3;
    // A T3 browser session is not a tailnet identity; /say wants one.
    if (!admitted || (isSay && !owner)) {
      unauthorized(res);
      return;
    }
    rateKey = admitted.key;
    t3ReadOnly = t3 ? !t3.canOperate : false;
  }

  // Every credential here is ambient (a network identity, T3's cookie, or the
  // token cookie, which a page on any other 127.0.0.1 port also sends), so a
  // write must come from our own origin. Curls and the panel send no Origin.
  if (isSay) {
    await handleSayRoute(req, res, method);
    return;
  }
  if (method !== "GET" && method !== "HEAD" && !sameOriginOrNone(req)) {
    sendJson(res, 403, { ok: false, error: "cross-origin" });
    return;
  }

  const path = url.pathname;

  // Phase 5 cutover (2026-07-23, owner-approved): `/` is the React SPA.
  if (method === "GET" && path === "/") {
    if (!mobileDistReady) {
      serveMobileAppMissing(res);
      return;
    }
    const indexPath = join(MOBILE_DIST_DIR, "index.html");
    if (!existsSync(indexPath) || !statSync(indexPath).isFile()) {
      serveMobileAppMissing(res);
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      "Content-Security-Policy": HTML_CSP,
    });
    res.end(readFileSync(indexPath, "utf-8"));
    return;
  }

  // Pre-cutover SPA path — kept because bookmarks/open tabs use it (the
  // bundle's base is /app/ so hashed assets live under /app/assets either way).
  if (method === "GET" && (path === "/app" || path === "/app/")) {
    if (!mobileDistReady) {
      serveMobileAppMissing(res);
      return;
    }
    const indexPath = join(MOBILE_DIST_DIR, "index.html");
    if (!existsSync(indexPath) || !statSync(indexPath).isFile()) {
      serveMobileAppMissing(res);
      return;
    }
    const html = readFileSync(indexPath, "utf-8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      "Content-Security-Policy": HTML_CSP,
    });
    res.end(html);
    return;
  }

  if (method === "GET" && path.startsWith("/app/assets/")) {
    if (!mobileDistReady) {
      serveMobileAppMissing(res);
      return;
    }
    const rel = path.slice("/app/assets/".length);
    const filePath = safePathUnder(join(MOBILE_DIST_DIR, "assets"), rel);
    if (!filePath) {
      res.writeHead(404);
      res.end();
      return;
    }
    serveFile(res, filePath, "public, max-age=31536000, immutable");
    return;
  }

  // Browsers request this unprompted; 404 shows as a console error on the page.
  if (method === "GET" && path === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (method === "GET" && path === "/snapshot") {
    sendJson(res, 200, buildPanelSnapshot());
    return;
  }

  if (method === "GET" && path.startsWith("/thread/")) {
    let sessionId = "";
    try {
      sessionId = decodeURIComponent(path.slice("/thread/".length));
    } catch {
      /* malformed escape: rejected below */
    }
    // A provider card (#224) is `t3:<hash>:<threadId>`; T3 thread ids carry
    // ':' and '%' and are only ever a SQL literal, never a path.
    const t3ThreadId = providerThreadIdOf(sessionId);
    // Real ids are UUIDs; the wider [a-z0-9-] admits mock-live harness ids
    // (mock-<ts>-<pid>) while still excluding every path-traversal character.
    const valid =
      t3ThreadId !== null
        ? /^[a-z0-9:%._-]{1,512}$/i.test(t3ThreadId)
        : /^[a-z0-9-]{8,64}$/i.test(sessionId);
    if (!valid) {
      sendJson(res, 400, { error: "invalid sessionId" });
      return;
    }
    const items =
      t3ThreadId !== null
        ? t3Thread(t3ThreadId)
        : isSiteSessionId(sessionId)
          ? siteThread(sessionId)
          : transcriptThread(sessionId);
    if (!items) {
      sendJson(res, 404, { error: "transcript not found" });
      return;
    }
    const parsedLimit = Number.parseInt(url.searchParams.get("limit") ?? "40", 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit >= 0 ? parsedLimit : 40;
    // A T3 thread comes windowed by owner turns already (#224).
    const window = t3ThreadId !== null ? items : tailMessages(items, limit);
    sendJson(res, 200, { sessionId, items: window });
    return;
  }

  if (method === "GET" && path === "/picker") {
    sendJson(res, 200, pickerPayload());
    return;
  }

  if (method === "GET" && path === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    // Subscribe BEFORE the bootstrap write: a state change landing between
    // the two would otherwise be missed until the next watched change.
    // (Duplicate frames are harmless — clients rev-gate or last-writer-win.)
    const writeSnap = () => writeSse(res, buildPanelSnapshot());
    sseClients.add(res);
    const unsub = subscribe(() => safe(writeSnap));
    sseUnsubs.add(unsub);
    writeSnap();
    const heartbeat = setInterval(() => {
      try {
        res.write(": heartbeat\n\n");
      } catch {
        /* client gone */
      }
    }, HEARTBEAT_MS);
    const cleanup = () => {
      clearInterval(heartbeat);
      unsub();
      sseUnsubs.delete(unsub);
      sseClients.delete(res);
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
    return;
  }

  if (method === "GET" && path === "/replay-list") {
    sendJson(res, 200, listReplays());
    return;
  }

  if (method === "GET" && path.startsWith("/replay-audio/")) {
    const name = safeReplayName(path.slice("/replay-audio/".length));
    if (!name) {
      res.writeHead(404);
      res.end();
      return;
    }
    const filePath = join(replayDir(), name);
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    serveReplayAudio(req, res, filePath);
    return;
  }

  // Live tail of a still-synthesizing replay (.mp3.part): send what's on disk,
  // then follow the file until it finalizes. ?from=<bytes> resumes mid-stream.
  if (method === "GET" && path.startsWith("/live-audio/")) {
    const name = safeReplayName(path.slice("/live-audio/".length));
    if (!name) {
      res.writeHead(404);
      res.end();
      return;
    }
    const filePath = join(replayDir(), name);
    const partPath = `${filePath}.part`;
    if (!existsSync(partPath) && !existsSync(filePath)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const fromRaw = Number(url.searchParams.get("from") ?? 0);
    const from = Number.isFinite(fromRaw) && fromRaw > 0 ? Math.floor(fromRaw) : 0;
    // Part already finalized: same contract (bytes from `from` to EOF, then
    // end) — the tail loop drains the final file and closes immediately.
    await serveLiveAudio(req, res, filePath, partPath, from);
    return;
  }

  if (method === "GET" && path.startsWith("/avatars/")) {
    const rel = path.slice("/avatars/".length);
    const filePath = safePathUnder(resolveAvatarsRoot(), rel);
    if (!filePath) {
      res.writeHead(404);
      res.end();
      return;
    }
    serveFile(res, filePath);
    return;
  }

  // Cached ack phrase clips ("<voiceId>/<file>.mp3") for phone-routed acks.
  if (method === "GET" && path.startsWith("/phrase-audio/")) {
    const rel = path.slice("/phrase-audio/".length);
    const filePath = rel.endsWith(".mp3") ? safePathUnder(PHRASES_DIR, rel) : null;
    if (!filePath) {
      res.writeHead(404);
      res.end();
      return;
    }
    serveFile(res, filePath);
    return;
  }

  if (method === "GET" && path === "/characters") {
    let characters: Record<string, unknown> = {};
    if (existsSync(CHARACTERS_PATH)) {
      try {
        characters = JSON.parse(readFileSync(CHARACTERS_PATH, "utf-8"));
      } catch {
        characters = {};
      }
    }
    // Effective voices (explicit → project → default), not the raw file.
    sendJson(res, 200, { characters, sessionVoices: effectiveSessionVoices() });
    return;
  }

  if (method === "GET" && path === "/project-voices") {
    sendJson(res, 200, projectVoicesPayload());
    return;
  }

  if (method === "POST" && path === "/action") {
    if (t3ReadOnly) {
      sendJson(res, 403, { ok: false, error: "read-only T3 session" });
      return;
    }
    if (actionRateLimited(rateKey)) {
      res.setHeader("Retry-After", String(Math.ceil(ACTION_WINDOW_MS / 1000)));
      sendJson(res, 429, { ok: false, error: "rate limited" });
      return;
    }
    let body: unknown;
    try {
      const raw = await readBody(req);
      body = raw ? JSON.parse(raw) : null;
    } catch {
      sendJson(res, 400, { ok: false });
      return;
    }
    // Every mobile intent — reply included — clears the one server-authoritative
    // allowlist before any dedicated path runs.
    const bodyType =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as { type?: unknown }).type
        : undefined;
    if (typeof bodyType !== "string" || !isMobileActionType(bodyType)) {
      sendJson(res, 400, { ok: false });
      return;
    }
    // Reply needs a real dispatch result — dedicated awaited path.
    if (bodyType === "reply") {
      const result = await handleReplyAction(body);
      if (!result) {
        sendJson(res, 400, { ok: false });
        return;
      }
      sendJson(res, 200, result);
      return;
    }
    if (!dispatchPanelAction(body)) {
      sendJson(res, 400, { ok: false });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  res.writeHead(404);
  res.end();
}

/**
 * /say for an admitted caller. A browser page may call it cross-origin only
 * from this Mac or the owner's tailnet (siteOriginAllowed), so CORS is
 * answered for those origins alone; curls send no Origin and need none.
 */
async function handleSayRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
): Promise<void> {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!(await siteOriginAllowed(origin))) {
      sendJson(res, 403, { ok: false, error: "origin" });
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  if (method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Private-Network": "true",
      "Access-Control-Max-Age": "600",
    });
    res.end();
    return;
  }
  if (method !== "POST") {
    sendJson(res, 405, { ok: false });
    return;
  }
  let body: unknown;
  try {
    const raw = await readBody(req, 64 * 1024);
    body = raw ? JSON.parse(raw) : null;
  } catch (err) {
    if (err instanceof BodyTooLarge) sendJson(res, 413, { ok: false, error: "body too large" });
    else sendJson(res, 400, { ok: false, error: "invalid JSON" });
    return;
  }
  const result = handleSay(body, origin);
  sendJson(res, result.status, result.body);
}

/** Optional port override for smoke tests. */
export function startMobileHttp(portOverride?: number): void {
  const port = portOverride ?? loadConfig().mobile_port;
  if (!port || port <= 0) return;
  if (httpServers.length) return;

  token = loadOrCreateToken();
  actionWindows.clear();

  mobileDistReady = existsSync(MOBILE_DIST_DIR) && existsSync(join(MOBILE_DIST_DIR, "index.html"));
  if (!mobileDistReady) {
    log(
      "mobile-http",
      `WARNING: mobile SPA dist missing at ${MOBILE_DIST_DIR} — GET /app will 503 until packages/mobile/dist is built and synced`,
    );
  }

  if (!noticeUnsub) {
    noticeUnsub = onNotice((msg) => broadcastSseNotice(msg.message));
  }

  const listenOn = (address: string): void => {
    const server = createServer((req, res) => {
      safe(() => {
        handleRequest(req, res).catch((err: any) => {
          log("mobile-http", `request error: ${err?.message ?? err}`);
          if (!res.headersSent) {
            res.writeHead(500);
            res.end();
          }
        });
      });
    });
    server.headersTimeout = HEADERS_TIMEOUT_MS;
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    server.on("error", (err) => {
      log("mobile-http", `server error (${address}): ${err.message}`);
    });
    server.listen(port, address);
    httpServers.push(server);
  };

  // Bind loopback + the tailnet only — never 0.0.0.0. Node binds one address
  // per server, so each address gets its own listener over the same handler.
  const tailscaleIp = tailscaleIPv4();
  boundTailnetIp = tailscaleIp;
  listenOn("127.0.0.1");
  if (tailscaleIp) listenOn(tailscaleIp);
  else {
    log(
      "mobile-http",
      "WARNING: no Tailscale IPv4 (100.64.0.0/10) found — bound to 127.0.0.1 only; the phone can't reach the room until Tailscale is up",
    );
  }

  // NEVER log the token: hook.log is long-lived, shoulder-surfable, and gets
  // pasted into debugging threads. `mobile_url.sh --local` prints it for this Mac.
  const shownIp = tailscaleIp ?? "127.0.0.1";
  const line =
    `Mobile room: http://${shownIp}:${port}/ ` +
    `(phones: by Tailscale login; this Mac: mobile_url.sh --local)`;
  log("mobile-http", line);
  console.log(line);
}

export function stopMobileHttp(): void {
  for (const unsub of sseUnsubs) {
    try {
      unsub();
    } catch {
      /* ignore */
    }
  }
  sseUnsubs.clear();
  sseClients.clear();
  if (noticeUnsub) {
    noticeUnsub();
    noticeUnsub = null;
  }
  for (const server of httpServers) {
    try {
      server.close();
    } catch {
      /* already closed */
    }
  }
  httpServers = [];
  actionWindows.clear();
  // Persist token across restarts (#72) — do not delete mobile_token.
  token = "";
  boundTailnetIp = null;
}
