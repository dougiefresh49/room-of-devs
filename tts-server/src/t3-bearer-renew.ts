import { spawn } from "child_process";
import { existsSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { TTS_DIR } from "./config.js";
import { log } from "./logger.js";
import { emitNotice } from "./services/commands.js";
import { invalidateT3BearerCache, t3BearerState } from "./t3-reply.js";

// AGENTS.md "Standing sign-offs" (#183): the daemon re-runs the installed
// provisioning script once the T3 reply bearer is under 7 days from expiry.
// The script mints a fresh 2-scope bearer and revokes its bootstrap admin
// session; a first provision (no bearer file) still needs Doug's yes.
export const RENEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CHECK_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 60_000;
const RUN_TIMEOUT_MS = 90_000;

export type RenewOutcome = "not_due" | "renewed" | "failed" | "busy";

interface RenewOptions {
  now?: number;
  scriptPath?: string;
  notify?: (message: string) => void;
}

let running = false;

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
  // Notification Center keeps it after the toast is gone. osascript string
  // literal: the message is our own fixed text, no quotes to escape.
  const child = spawn(
    "osascript",
    ["-e", `display notification "${message}" with title "Room of Devs"`],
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
    const finish = (ok: boolean, reason: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, reason });
    };
    const child = spawn("/bin/bash", [scriptPath], {
      cwd: homedir(),
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    // The script's own messages are fixed `t3-provision-bearer: <reason>`
    // lines; its CLI children write to /dev/null, so no credential reaches here.
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf-8")).slice(-400);
    });
    // SIGTERM runs the script's trap, which revokes a half-made admin session.
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(false, "timed out");
    }, RUN_TIMEOUT_MS);
    child.on("error", (e) => finish(false, e.message));
    child.on("close", (code) => {
      const last = stderr.trim().split("\n").pop() ?? "";
      finish(code === 0, code === 0 ? "" : last.slice(0, 200) || `exit ${code}`);
    });
  });
}

/** One check: renew when due, notify Doug when renewal fails. Never throws. */
export async function checkT3BearerRenewal(opts: RenewOptions = {}): Promise<RenewOutcome> {
  if (running) return "busy";
  const now = opts.now ?? Date.now();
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
    if (result.ok && !t3BearerRenewalDue(after, now)) {
      log("t3-renew", `T3 reply bearer renewed; expires ${centralTime(after.expMs!)}`);
      return "renewed";
    }
    const reason = result.ok ? "new bearer is still near expiry" : result.reason;
    log("t3-renew", `T3 reply bearer renewal failed: ${reason}`);
    notify(
      `T3 reply bearer renewal failed (${reason.replace(/["\\]/g, "")}); phone replies to T3 cards stop at ${expires}`,
    );
    return "failed";
  } catch (err: any) {
    log("t3-renew", `T3 reply bearer renewal error: ${err?.message ?? err}`);
    return "failed";
  } finally {
    running = false;
  }
}

/** At boot (after a minute) and every 6 hours. */
export function startT3BearerRenewal(): void {
  setTimeout(() => void checkT3BearerRenewal(), FIRST_CHECK_MS).unref?.();
  setInterval(() => void checkT3BearerRenewal(), CHECK_MS).unref?.();
}
