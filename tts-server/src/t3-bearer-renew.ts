import { spawn } from "child_process";
import { closeSync, existsSync, openSync, utimesSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { TTS_DIR } from "./config.js";
import { log } from "./logger.js";
import { emitNotice } from "./services/commands.js";
import { T3_AUTH_REV_PATH, invalidateT3BearerCache, t3BearerState } from "./t3-reply.js";

// AGENTS.md "Standing sign-offs" (#183): the daemon re-runs the installed
// provisioning script once the T3 reply bearer is under 7 days from expiry.
// The script mints a fresh 2-scope bearer and revokes its bootstrap admin
// session; a first provision (no bearer file) still needs Doug's yes.
export const RENEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CHECK_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 60_000;
const RUN_TIMEOUT_MS = 90_000;
const KILL_GRACE_MS = 30_000;

export type RenewOutcome = "not_due" | "renewed" | "failed" | "busy";

interface RenewOptions {
  now?: number;
  scriptPath?: string;
  notify?: (message: string) => void;
}

let running = false;
// The in-flight script's group, so daemon shutdown can end it (detached, it
// is outside the group `tts-server.sh stop` kills).
let stopActive: (() => void) | null = null;

/** Due when a bearer exists with a readable expiry under the window (expired counts). */
export function t3BearerRenewalDue(
  state: { present: boolean; expMs: number | null },
  now: number,
): boolean {
  return state.present && state.expMs !== null && state.expMs - now < RENEW_WINDOW_MS;
}

/** "2027-01-06 11:57 CST": what Doug reads is US Central, 24-hour, zone labeled. */
function centralTime(ms: number): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    })
      .formatToParts(ms)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${parts.timeZoneName}`;
}

function notifyDoug(message: string): void {
  emitNotice(message);
  // Notification Center keeps it after the toast is gone. The message goes
  // in as an argument, so nothing in it is parsed as AppleScript.
  const child = spawn(
    "osascript",
    [
      "-e",
      "on run argv",
      "-e",
      'display notification (item 1 of argv) with title "Room of Devs"',
      "-e",
      "end run",
      message,
    ],
    { stdio: "ignore", cwd: homedir() },
  );
  child.on("error", () => {});
}

function runScript(scriptPath: string): Promise<{ ok: boolean; reason: string }> {
  return new Promise((resolve) => {
    // Only what the script needs: node (the daemon's own), lsof/ps/stat, HOME,
    // TMPDIR. No API keys. cwd is HOME so no child is born in the install dir.
    const env: NodeJS.ProcessEnv = {
      TTS_DIR,
      HOME: process.env.HOME ?? homedir(),
      PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin", process.env.PATH]
        .filter(Boolean)
        .join(":"),
    };
    if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
    if (process.env.USER) env.USER = process.env.USER;

    let stderr = "";
    let settled = false;
    let timedOut = false;
    const finish = (ok: boolean, reason: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      stopActive = null;
      resolve({ ok, reason });
    };
    // Its own process group, so a timeout reaches the T3 CLI it is waiting on
    // too, and bash's cleanup trap gets to run.
    const child = spawn("/bin/bash", [scriptPath], {
      cwd: homedir(),
      env,
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        /* already gone */
      }
    };
    stopActive = () => killGroup("SIGTERM");
    // The script's own messages are fixed `t3-provision-bearer: <reason>`
    // lines; its CLI children write to /dev/null, so no credential reaches here.
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf-8")).slice(-400);
    });
    // SIGTERM to the group ends the CLI or node step bash is waiting on, then
    // bash's trap revokes a half-made admin session. Wait for close; the
    // caller judges the outcome from the bearer file, not from this flag.
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => {
        killGroup("SIGKILL");
        finish(false, "timed out");
      }, KILL_GRACE_MS);
    }, RUN_TIMEOUT_MS);
    child.on("error", (e) => finish(false, e.message));
    child.on("close", (code) => {
      const last = stderr
        .trim()
        .split("\n")
        .pop()
        ?.replace(/^t3-provision-bearer: /, "");
      if (code === 0) finish(true, "");
      else finish(false, timedOut ? "timed out" : (last || `exit ${code}`).slice(0, 200));
    });
  });
}

/** Consequence first, so a truncated banner still says what broke. */
function failureMessage(
  expired: boolean,
  expires: string,
  reason: string,
  willRetry: boolean,
): string {
  // Not retrying means the installed bearer has no readable expiry, which
  // t3-reply.ts treats as not provisioned: replies have stopped already.
  if (!willRetry) {
    return "Phone replies to T3 cards stopped: bearer renewal installed a bearer the daemon cannot read. Not retrying; needs a look.";
  }
  const when = expired ? `stopped at ${expires}` : `stop at ${expires}`;
  return `Phone replies to T3 cards ${when}: bearer renewal failed (${reason}). Retrying every 6 hours.`;
}

/** One check: renew when due, notify Doug when renewal fails. Never throws. */
export async function checkT3BearerRenewal(opts: RenewOptions = {}): Promise<RenewOutcome> {
  if (running) return "busy";
  const now = opts.now ?? Date.now();
  // Fresh read: a by-hand renewal seconds ago must not look due from cache.
  invalidateT3BearerCache();
  const state = t3BearerState();
  if (!t3BearerRenewalDue(state, now)) return "not_due";

  const scriptPath = opts.scriptPath ?? join(TTS_DIR, "scripts", "t3-provision-bearer.sh");
  const notify = opts.notify ?? notifyDoug;
  const expires = centralTime(state.expMs!);
  running = true;
  try {
    log("t3-renew", `T3 reply bearer expires ${expires}; renewing`);
    const result = existsSync(scriptPath)
      ? await runScript(scriptPath)
      : { ok: false, reason: "provisioning script is not installed" };
    invalidateT3BearerCache();
    const after = t3BearerState();
    // Judge by the file: a script that exited 0 but left no readable, fresh
    // expiry is a failure (an undecodable token would otherwise read "not due").
    const renewed = after.present && after.expMs !== null && after.expMs - now >= RENEW_WINDOW_MS;
    if (renewed) {
      // The script touches this too; touching again makes sure state-watch
      // rebroadcasts the card as replyable even if its touch failed.
      try {
        closeSync(openSync(T3_AUTH_REV_PATH, "a"));
        const t = new Date();
        utimesSync(T3_AUTH_REV_PATH, t, t);
      } catch {
        /* the bearer cache is already invalidated */
      }
      log("t3-renew", `T3 reply bearer renewed; expires ${centralTime(after.expMs!)}`);
      return "renewed";
    }
    const reason = result.ok ? "no fresh bearer was installed" : result.reason;
    log("t3-renew", `T3 reply bearer renewal failed: ${reason}`);
    // An unreadable new bearer is never "due" again, so no retry would come.
    notify(failureMessage(state.expMs! <= now, expires, reason, t3BearerRenewalDue(after, now)));
    return "failed";
  } catch (err: any) {
    log("t3-renew", `T3 reply bearer renewal error: ${err?.message ?? err}`);
    notify(failureMessage(state.expMs! <= now, expires, "renewal error", true));
    return "failed";
  } finally {
    running = false;
  }
}

/** Daemon shutdown: SIGTERM an in-flight run so its cleanup trap runs. */
export function stopT3BearerRenewal(): void {
  stopActive?.();
}

/** At boot (after a minute) and every 6 hours. */
export function startT3BearerRenewal(): void {
  // The script always mints against the live ~/.t3, so only the default
  // install renews; a scratch instance (TTS_DIR or TTS_DIR_OVERRIDE) never does.
  if (resolve(TTS_DIR) !== resolve(homedir(), ".cursor", "tts")) {
    log("t3-renew", "T3 reply bearer renewal is off for a non-default TTS_DIR");
    return;
  }
  setTimeout(() => void checkT3BearerRenewal(), FIRST_CHECK_MS).unref?.();
  setInterval(() => void checkT3BearerRenewal(), CHECK_MS).unref?.();
}
