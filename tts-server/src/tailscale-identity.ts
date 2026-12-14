import { execFile } from "child_process";
import { existsSync } from "fs";
import { log } from "./logger.js";

/**
 * Admit a tailnet peer when Tailscale says it belongs to the same user as this
 * Mac (#191). `tailscale whois` names the peer's user; the Mac's own
 * `Self.UserID` from `tailscale status` is the only identity compared against,
 * so no login, device name or allowlist is stored or configured anywhere.
 */

// The daemon's PATH may lack /usr/local/bin, so absolute paths come first.
const CLI_CANDIDATES = [
  "/usr/local/bin/tailscale",
  "/opt/homebrew/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];
const CLI_TIMEOUT_MS = 2_000;
const PASS_TTL_MS = 5 * 60_000;
const FAIL_TTL_MS = 30_000;
const CACHE_MAX = 64;
const IN_FLIGHT_MAX = 16;
const ERROR_LOG_INTERVAL_MS = 60_000;

/** `key`: the per-device rate-limit key, `ts:<node ID>`. */
export type TailnetOwner = { key: string } | null;

const cache = new Map<string, { verdict: TailnetOwner; expiresAt: number }>();
const inFlight = new Map<string, Promise<TailnetOwner>>();
let selfUserId: string | null = null;
/** The tailnet's MagicDNS suffix ("tailXXXX.ts.net"), read with the self id. */
let dnsSuffix: string | null = null;
/** When selfUserId was read; re-read after PASS_TTL_MS so a retag or account switch is seen. */
let selfReadAt = 0;
let selfPending: Promise<string | null> | null = null;
let lastErrorLogAt = 0;

/** IPv4 in Tailscale's CGNAT range 100.64.0.0/10; accepts the `::ffff:` form. */
export function tailnetIPv4(address: string | undefined): string | null {
  if (!address) return null;
  const ip = address.startsWith("::ffff:") ? address.slice(7) : address;
  const octets = ip.split(".");
  if (octets.length !== 4 || !octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)) {
    return null;
  }
  const second = Number(octets[1]);
  return octets[0] === "100" && second >= 64 && second <= 127 ? ip : null;
}

// Never include an IP, login, display name or ID here.
function logCheckError(reason: string): void {
  const now = Date.now();
  if (now - lastErrorLogAt < ERROR_LOG_INTERVAL_MS) return;
  lastErrorLogAt = now;
  log(
    "tailscale-identity",
    `Tailscale identity check failed (${reason}); tailnet requests get 401`,
  );
}

function cliPath(): string {
  return CLI_CANDIDATES.find((p) => existsSync(p)) ?? "tailscale";
}

function runCli(args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      cliPath(),
      args,
      { timeout: CLI_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

/**
 * Tailscale IDs are int64 and run past 2^53, so JSON numbers would round.
 * Quote every `ID`/`UserID`/`User` number before parsing and compare strings.
 */
function parseWithIdStrings(text: string): unknown {
  try {
    return JSON.parse(text.replace(/"(ID|UserID|User)":\s*(-?\d+)/g, '"$1":"$2"'));
  } catch {
    return null;
  }
}

function tagged(tags: unknown): boolean {
  return Array.isArray(tags) && tags.length > 0;
}

function idString(value: unknown): string | null {
  return typeof value === "string" && /^\d+$/.test(value) && value !== "0" ? value : null;
}

async function resolveSelfUserId(): Promise<string | null> {
  if (selfUserId && Date.now() - selfReadAt < PASS_TTL_MS) return selfUserId;
  if (!selfPending) {
    selfPending = runCli(["status", "--json"])
      .then((out) => {
        const status = parseWithIdStrings(out ?? "") as {
          Self?: { UserID?: unknown; Tags?: unknown };
          MagicDNSSuffix?: unknown;
        } | null;
        const self = status?.Self;
        const suffix = status?.MagicDNSSuffix;
        dnsSuffix =
          typeof suffix === "string" && /^[a-z0-9.-]+\.ts\.net$/i.test(suffix)
            ? suffix.toLowerCase()
            : null;
        // A tagged Mac's UserID is the shared tagged-devices user, which every
        // tagged node on the tailnet carries: refuse rather than admit them all.
        if (tagged(self?.Tags)) {
          selfUserId = null;
          logCheckError("this Mac is a tagged device");
          return null;
        }
        const id = idString(self?.UserID);
        // A failure is not remembered; the next call tries again.
        selfUserId = id;
        if (id) selfReadAt = Date.now();
        else logCheckError(out === null ? "status failed" : "status unparsable");
        return id;
      })
      .finally(() => {
        selfPending = null;
      });
  }
  return selfPending;
}

/**
 * This tailnet's MagicDNS suffix, or null when Tailscale can't say or the Mac
 * is tagged. Hosts under it are the owner's own devices; any other *.ts.net
 * name (a Funnel site, say) is not.
 */
export async function tailnetDnsSuffix(): Promise<string | null> {
  return (await resolveSelfUserId()) ? dnsSuffix : null;
}

async function check(ip: string): Promise<TailnetOwner> {
  const self = await resolveSelfUserId();
  if (!self) return null;
  const out = await runCli(["whois", "--json", ip]);
  if (out === null) {
    logCheckError("whois failed");
    return null;
  }
  const who = parseWithIdStrings(out) as {
    Node?: { ID?: unknown; Tags?: unknown };
    UserProfile?: { ID?: unknown };
  } | null;
  // A tagged node belongs to no person, whatever user ID it reports.
  if (tagged(who?.Node?.Tags)) return null;
  const userId = idString(who?.UserProfile?.ID);
  const nodeId = idString(who?.Node?.ID);
  if (!userId || !nodeId) {
    logCheckError("whois unparsable");
    return null;
  }
  return userId === self ? { key: `ts:${nodeId}` } : null;
}

function remember(ip: string, verdict: TailnetOwner): void {
  const now = Date.now();
  cache.set(ip, { verdict, expiresAt: now + (verdict ? PASS_TTL_MS : FAIL_TTL_MS) });
  if (cache.size <= CACHE_MAX) return;
  for (const [k, v] of cache) if (v.expiresAt <= now) cache.delete(k);
  // Still full of live entries: drop the oldest (Map keeps insertion order).
  for (const k of cache.keys()) {
    if (cache.size <= CACHE_MAX) break;
    cache.delete(k);
  }
}

/**
 * Pass when the tailnet peer at `peerIp` is signed in as the same Tailscale
 * user as this Mac. Null on anything else, errors and timeouts included.
 */
export async function tailnetOwner(peerIp: string): Promise<TailnetOwner> {
  const ip = tailnetIPv4(peerIp);
  if (!ip) return null;

  const hit = cache.get(ip);
  if (hit && hit.expiresAt > Date.now()) return hit.verdict;
  const pending = inFlight.get(ip);
  if (pending) return pending;
  // A burst from many addresses must not fan out into CLI processes; not cached.
  if (inFlight.size >= IN_FLIGHT_MAX) return null;

  const run = check(ip)
    .catch(() => null)
    .then((verdict) => {
      remember(ip, verdict);
      return verdict;
    })
    .finally(() => inFlight.delete(ip));
  inFlight.set(ip, run);
  return run;
}
