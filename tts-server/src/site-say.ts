import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { spawn } from "child_process";
import { createHash } from "crypto";
import { FAILED_DIR, PLAYED_DIR, QUEUE_DIR, TTS_DIR, loadMutedSessions } from "./config.js";
import { isLiveSession } from "./live-mode.js";
import { log } from "./logger.js";
import { siteSessionId } from "./site-id.js";
import { setSessionState } from "./state.js";
import { tailnetDnsSuffix, tailnetIPv4 } from "./tailscale-identity.js";

// POST /say (#204): a local tool or page asks for text to be read aloud. Each
// site is one card; its items ride the same queue, hand-raise, grant and live
// paths as a Claude session's turn-finals (index.ts reads `source: "site"`).
// Every accepted request bills one synthesis, so the guards below run first.

/** Longest text accepted. Speech is cut far shorter by index.ts's caps. */
const SITE_TEXT_MAX = 4800;
const SITE_NAME_MAX = 40;
const TITLE_MAX = 120;
/** The same site posting the same text inside this window is one request. */
const DEDUP_WINDOW_MS = 60_000;
const RATE_WINDOW_MS = 60_000;
const PER_SITE_PER_WINDOW = 6;
const ALL_SITES_PER_WINDOW = 20;

let lastQueuedAt = 0;
/** "<sessionId>:<text hash>" → when that text was queued. One daemon serves /say, so memory is enough. */
const recentTexts = new Map<string, number>();

function textKey(sessionId: string, text: string): string {
  return `${sessionId}:${createHash("sha256").update(text.replace(/\s+/g, " ")).digest("hex")}`;
}

function recentlyQueued(key: string): boolean {
  const now = Date.now();
  for (const [k, at] of recentTexts) if (now - at > DEDUP_WINDOW_MS) recentTexts.delete(k);
  return recentTexts.has(key);
}
const windows = new Map<string, { start: number; count: number }>();

function overBudget(key: string, max: number): boolean {
  const now = Date.now();
  const win = windows.get(key);
  if (!win || now - win.start >= RATE_WINDOW_MS) {
    windows.set(key, { start: now, count: 1 });
    if (windows.size > 128) {
      for (const [k, w] of windows) if (now - w.start >= RATE_WINDOW_MS) windows.delete(k);
    }
    return false;
  }
  win.count += 1;
  return win.count > max;
}

const LOCAL_ORIGIN_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * May a browser page on this Origin call /say? Only pages on this Mac or the
 * owner's tailnet: anything else (a public site, a `null` sandboxed or file://
 * origin) is a page that could spend credits from the owner's browser.
 */
export async function siteOriginAllowed(origin: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (LOCAL_ORIGIN_HOSTS.has(host) || tailnetIPv4(host)) return true;
  const suffix = await tailnetDnsSuffix();
  return !!suffix && host.endsWith(`.${suffix}`);
}

export type SayResult = { status: number; body: Record<string, unknown> };

function cleanName(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const s = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s ? s.slice(0, max) : null;
}

/** Validate, guard and queue one read-aloud request. `origin` names a site that sent none. */
export function handleSay(body: unknown, origin: string | undefined): SayResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, body: { ok: false, error: "expected a JSON object" } };
  }
  const b = body as Record<string, unknown>;
  if (typeof b.text !== "string" || !b.text.trim()) {
    return { status: 400, body: { ok: false, error: "text is required" } };
  }
  const text = b.text.trim();
  if (text.length > SITE_TEXT_MAX) {
    return { status: 413, body: { ok: false, error: `text over ${SITE_TEXT_MAX} chars` } };
  }
  let originHost: string | null = null;
  try {
    originHost = origin ? new URL(origin).host : null;
  } catch {
    /* no usable origin */
  }
  const site = cleanName(b.site, SITE_NAME_MAX) ?? originHost;
  if (!site) {
    return { status: 400, body: { ok: false, error: "site is required without an Origin" } };
  }
  const title = cleanName(b.title, TITLE_MAX);
  const rewrite = b.rewrite === true;

  const sessionId = siteSessionId(site);
  const short = sessionId.slice(0, 12);
  if (overBudget(sessionId, PER_SITE_PER_WINDOW) || overBudget("*", ALL_SITES_PER_WINDOW)) {
    return { status: 429, body: { ok: false, error: "rate limited" } };
  }
  // A double-clicked button is one read, not two bills.
  const dedupKey = textKey(sessionId, text);
  if (recentlyQueued(dedupKey)) {
    return { status: 200, body: { ok: true, sessionId, site, deduped: true } };
  }

  // Strictly increasing, so two requests in one millisecond never share a name.
  const now = Math.max(Date.now(), lastQueuedAt + 1);
  lastQueuedAt = now;
  const epoch = Math.floor(now / 1000);
  const ms = String(now % 1000).padStart(3, "0");
  const filename = `${epoch}-${ms}-cc-${short}.json`;
  const filepath = join(QUEUE_DIR, filename);
  const item = {
    text,
    conversation_id: sessionId,
    generation_id: "",
    model: "site",
    timestamp: String(epoch),
    thread_title: title ? `${site}: ${title}` : site,
    spoken: false,
    source: "site",
    site,
    ...(title ? { title } : {}),
    ...(rewrite ? { rewrite: true } : {}),
  };
  mkdirSync(QUEUE_DIR, { recursive: true });
  // The card first, so a queue item never lands for a session with no card.
  // A muted site keeps a card too (idle, no raised hand), so retention sees it.
  const muted = loadMutedSessions().includes(sessionId);
  setSessionState(sessionId, muted ? "idle" : "hand_raised", { name: site });
  const tmp = `${filepath}.tmp`;
  writeFileSync(tmp, JSON.stringify(item, null, 2));
  renameSync(tmp, filepath);
  recentTexts.set(dedupKey, Date.now());
  log("site", `Queued: ${filename} (${text.length} chars)${rewrite ? " rewrite" : ""}`);

  const notify = join(TTS_DIR, "scripts", "notify_queued.sh");
  if (!muted && existsSync(notify)) {
    try {
      spawn("bash", [notify, filepath], { stdio: "ignore", detached: true }).unref();
    } catch {
      /* the chime is optional */
    }
  }
  return {
    status: 202,
    body: { ok: true, sessionId, site, queued: filename, live: isLiveSession(sessionId), muted },
  };
}

interface SiteThreadItem {
  role: "agent";
  text: string;
  at: string | null;
  final: true;
}

/** A site's messages, oldest first, from the queue item dirs (the chat view's history). */
export function siteThread(sessionId: string): SiteThreadItem[] {
  const suffix = `-cc-${sessionId.slice(0, 12)}.json`;
  const items: { name: string; item: SiteThreadItem }[] = [];
  for (const dir of [PLAYED_DIR, QUEUE_DIR, FAILED_DIR]) {
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((f) => f.endsWith(suffix));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const q = JSON.parse(readFileSync(join(dir, name), "utf-8"));
        if (q?.conversation_id !== sessionId || typeof q.text !== "string") continue;
        const epoch = Number(q.timestamp);
        const at = Number.isFinite(epoch) ? new Date(epoch * 1000).toISOString() : null;
        // The text exactly as queued: the chat matches saved clips on it.
        items.push({ name, item: { role: "agent", text: q.text.slice(0, 2000), at, final: true } });
      } catch {
        /* a torn or foreign file */
      }
    }
  }
  return items.sort((a, b) => a.name.localeCompare(b.name)).map((x) => x.item);
}
