import { readFileSync, existsSync, readdirSync, statSync, writeFileSync, renameSync } from "fs";
import { join, dirname } from "path";
import { homedir } from "os";
import { fileURLToPath } from "url";
import { spawnSync } from "child_process";
import { isT3SubagentSession } from "./t3-thread-state.js";
import * as v from "valibot";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Q-14: honor TTS_DIR (scripts/lib/tts-dir.sh parity). TTS_DIR_OVERRIDE wins
// for scratch tests that must not touch a real instance directory.
export const TTS_DIR =
  process.env.TTS_DIR_OVERRIDE ?? process.env.TTS_DIR ?? join(homedir(), ".cursor", "tts");
export const QUEUE_DIR = join(TTS_DIR, "queue");
export const PLAYED_DIR = join(TTS_DIR, "played");
export const LOG_FILE = join(TTS_DIR, "logs", "hook.log");
export const SESSIONS_DIR =
  process.env.SESSIONS_DIR_OVERRIDE ?? join(homedir(), ".claude", "sessions");
export const CONFIG_PATH = join(TTS_DIR, "config.json");
export const SESSION_VOICES_PATH = join(TTS_DIR, "session_voices.json");
// Per-project voice picks ({ "<project name>": "<voiceId>" }); the fallback
// between an explicit session_voices entry and the config default (#97).
export const PROJECT_VOICES_PATH = join(TTS_DIR, "project_voices.json");
export const MUTED_SESSIONS_PATH = join(TTS_DIR, "muted_sessions.json");
export const NICKNAMES_PATH = join(TTS_DIR, "nicknames.json");
export const PHRASES_DIR = join(TTS_DIR, "sounds", "phrases");
export const STREAM_PID_FILE = join(TTS_DIR, ".stream-playback-pid");
// Legacy PID file read by pause.sh — written alongside STREAM_PID_FILE so
// that control works.
export const PLAYBACK_PID_FILE = join(TTS_DIR, ".playback-pid");
export const STREAM_LOCK = join(TTS_DIR, ".stream-lock");
export const PROCESSING_DIR = join(TTS_DIR, ".processing");
export const FAILED_DIR = join(TTS_DIR, "failed");
// Per-session room state, one file per session (see state.ts).
export const STATE_DIR = join(TTS_DIR, "state");
// Arcade encoder button map, written by `tsx src/hid.ts learn` (see hid.ts).
export const ARCADE_BUTTONS_PATH = join(TTS_DIR, "arcade_buttons.json");
// PTT intent drop dir — interpreter Stage 1 IPC (see interpreter/service.ts).
export const INTENTS_DIR = join(TTS_DIR, "intents");
export const INTENTS_DONE_DIR = join(INTENTS_DIR, "done");

export interface Config {
  elevenlabs_voice_id: string;
  elevenlabs_model_id: string;
  gemini_model: string;
  default_speed: number;
  notifications_enabled: boolean;
  notification_sound: string;
  streaming_enabled: boolean;
  playback_mode: "auto" | "announce" | "silent";
  played_retention_count: number;
  // failed/ has the same unbounded-growth problem; pruned at daemon startup.
  failed_retention_count: number;
  // Prompt-ack behavior on UserPromptSubmit:
  // "always" = fresh Gemini-generated ack (default), "cached" = free cached
  // phrase only, "off" = silent. Ask-user question readouts are unaffected.
  dynamic_responses: "always" | "cached" | "off";
  // Gate the arcade-encoder HID input (hid.ts). Inert until true — the daemon
  // only opens the device at boot when this is set.
  arcade_enabled: boolean;
  // Agent panel WebSocket port (panel-ws.ts). 0 = disabled.
  panel_port: number;
  // LAN mobile room HTTP port (mobile-http.ts). 0 = disabled. Default 4785.
  mobile_port: number;
  // Experimental: auto-hold the room while a meeting app is frontmost/recent.
  dnd_auto: boolean;
  dnd_apps: string[];
  // Conversational interpreter (Stage 1) — PTT intent routing in-daemon.
  interpreter_enabled: boolean;
  interpreter_model: string;
  // On timeout the coordinator falls back to rules + bound-target inject.
  interpreter_timeout_ms: number;
}

const DEFAULTS: Config = {
  elevenlabs_voice_id: "",
  elevenlabs_model_id: "eleven_v4",
  gemini_model: "gemini-3.5-flash-lite",
  default_speed: 1.25,
  notifications_enabled: false,
  notification_sound: "random_sfx",
  streaming_enabled: false,
  playback_mode: "auto",
  played_retention_count: 50,
  failed_retention_count: 50,
  dynamic_responses: "always",
  arcade_enabled: false,
  panel_port: 4780,
  mobile_port: 4785,
  dnd_auto: false,
  dnd_apps: ["zoom.us", "FaceTime", "Microsoft Teams", "Webex"],
  interpreter_enabled: true,
  interpreter_model: "gemini-3.5-flash-lite",
  interpreter_timeout_ms: 4000,
};

// M-13: validate config.json with valibot; unknown keys are ignored (spread).
const ConfigSchema = v.object({
  elevenlabs_voice_id: v.string(),
  elevenlabs_model_id: v.string(),
  gemini_model: v.string(),
  default_speed: v.number(),
  notifications_enabled: v.boolean(),
  notification_sound: v.string(),
  streaming_enabled: v.boolean(),
  playback_mode: v.picklist(["auto", "announce", "silent"]),
  played_retention_count: v.number(),
  failed_retention_count: v.number(),
  dynamic_responses: v.picklist(["always", "cached", "off"]),
  arcade_enabled: v.boolean(),
  panel_port: v.number(),
  mobile_port: v.number(),
  dnd_auto: v.boolean(),
  dnd_apps: v.array(v.string()),
  interpreter_enabled: v.boolean(),
  interpreter_model: v.string(),
  interpreter_timeout_ms: v.number(),
});

function issueKey(issue: v.BaseIssue<unknown>): string {
  const path = issue.path;
  if (!path || path.length === 0) return "(root)";
  return path.map((p) => String(p.key ?? p.type)).join(".");
}

function parseConfigObject(raw: Record<string, unknown>): Config {
  const merged = { ...DEFAULTS, ...raw };
  const result = v.safeParse(ConfigSchema, merged);
  if (result.success) return result.output;

  // Name every bad key, then retry with those keys stripped (graceful defaults).
  const badKeys = new Set<string>();
  for (const issue of result.issues) {
    const key = issueKey(issue);
    badKeys.add(key.split(".")[0] ?? key);
    console.error(`config.json: invalid ${key}: ${issue.message}`);
  }
  const cleaned: Record<string, unknown> = { ...raw };
  for (const key of badKeys) {
    if (key && key !== "(root)") delete cleaned[key];
  }
  const retry = v.safeParse(ConfigSchema, { ...DEFAULTS, ...cleaned });
  if (retry.success) return retry.output;
  console.error("config.json: validation failed after stripping bad keys — using defaults");
  return { ...DEFAULTS };
}

let cachedConfig: Config | null = null;
let configMtime = 0;
let rawHasPlaybackMode = false;

export function loadConfig(): Config {
  try {
    const mtime = statSync(CONFIG_PATH).mtimeMs;
    if (cachedConfig && mtime === configMtime) return cachedConfig;

    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      console.error("config.json: root must be an object — using defaults");
      rawHasPlaybackMode = false;
      return { ...DEFAULTS };
    }
    rawHasPlaybackMode = "playback_mode" in raw;
    cachedConfig = parseConfigObject(raw);
    configMtime = mtime;
    return cachedConfig;
  } catch {
    // Missing file / unreadable JSON — same graceful defaults as before.
    rawHasPlaybackMode = false;
    return { ...DEFAULTS };
  }
}

export function effectivePlaybackMode(): "auto" | "announce" | "silent" {
  const c = loadConfig();
  if (rawHasPlaybackMode) return c.playback_mode;
  return c.streaming_enabled ? "auto" : "silent";
}

export function loadSessionVoices(): Record<string, string> {
  try {
    if (!existsSync(SESSION_VOICES_PATH)) return {};
    return JSON.parse(readFileSync(SESSION_VOICES_PATH, "utf-8"));
  } catch {
    return {};
  }
}

/** Raw project_voices.json map; non-string values are dropped. */
export function loadProjectVoices(): Record<string, string> {
  try {
    if (!existsSync(PROJECT_VOICES_PATH)) return {};
    const data = JSON.parse(readFileSync(PROJECT_VOICES_PATH, "utf-8")) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    // Null prototype: keys are project names, never inherited properties.
    const out: Record<string, string> = Object.create(null);
    for (const [k, v] of Object.entries(data)) {
      if (typeof v === "string" && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Atomic replace (tmp + rename) so hook readers never see partial JSON. */
export function saveProjectVoices(map: Record<string, string>): void {
  const tmp = `${PROJECT_VOICES_PATH}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n");
  renameSync(tmp, PROJECT_VOICES_PATH);
}

// One physical button on the encoder. Keyed by HID bit-index in the map;
// `name` is the friendly label learn mode assigns, and exactly one of
// `character` (color buttons → floor grant / PTT for that persona's session)
// or `action` (global commands) drives dispatch. See hid.ts.
export const ARCADE_NAMED_COLORS = [
  "white",
  "blue",
  "red",
  "teal",
  "yellow",
  "green",
  "black",
] as const;

export type ArcadeNamedColor = (typeof ARCADE_NAMED_COLORS)[number];

export type StickDirection = "left" | "right" | "up" | "down";
export type StickPole = "low" | "high";

// Analog stick direction → axis byte + which way deflection goes.
// Learned by hold-sampling, not bit-edge capture (axes are centered ~127).
export interface StickMapping {
  byte: number;
  pole: StickPole;
}

export interface ArcadeButton {
  name: string;
  character?: string;
  action?: string;
  // Optional distinct action for a long press (≥ HOLD_MS). Without it, a held
  // action button just fires `action` on release.
  hold_action?: string;
  // Legacy: stick dirs used to live in buttons keyed by bit index. Ignored on
  // load — real mappings are in ArcadeButtons.sticks.
  stick?: StickDirection;
  // Panel UI tint — named arcade colors or a hex string (#rgb / #rrggbb).
  color?: string;
  notes?: string;
}

export interface ArcadeButtons {
  device_hint: string;
  buttons: Record<string, ArcadeButton>;
  sticks?: Partial<Record<StickDirection, StickMapping>>;
}

// Substring alternation matched against product+manufacturer during device
// discovery. The Fosiya/DragonRise encoder enumerates as "Generic USB Joystick".
export const DEFAULT_DEVICE_HINT = "joystick|usb gamepad|generic";

let cachedArcade: ArcadeButtons | null = null;
let arcadeMtime = 0;

function parseStickMapping(raw: unknown): StickMapping | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const byte = typeof o.byte === "number" && Number.isInteger(o.byte) ? o.byte : NaN;
  const pole = o.pole === "low" || o.pole === "high" ? o.pole : null;
  if (!Number.isFinite(byte) || byte < 0 || !pole) return null;
  return { byte, pole };
}

function parseSticks(raw: unknown): Partial<Record<StickDirection, StickMapping>> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Partial<Record<StickDirection, StickMapping>> = {};
  for (const dir of ["left", "right", "up", "down"] as const) {
    const m = parseStickMapping((raw as Record<string, unknown>)[dir]);
    if (m) out[dir] = m;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Drop legacy stick-in-buttons entries (bit-index model was wrong for axes). */
function stripLegacyStickButtons(
  buttons: Record<string, ArcadeButton>,
): Record<string, ArcadeButton> {
  const out: Record<string, ArcadeButton> = {};
  for (const [k, v] of Object.entries(buttons)) {
    if (!v || typeof v !== "object") continue;
    if (v.stick) continue;
    out[k] = v;
  }
  return out;
}

export function loadArcadeButtons(): ArcadeButtons {
  const fallback: ArcadeButtons = {
    device_hint: DEFAULT_DEVICE_HINT,
    buttons: {},
  };
  try {
    const mtime = statSync(ARCADE_BUTTONS_PATH).mtimeMs;
    if (cachedArcade && mtime === arcadeMtime) return cachedArcade;
    const raw = JSON.parse(readFileSync(ARCADE_BUTTONS_PATH, "utf-8"));
    const buttons =
      raw.buttons && typeof raw.buttons === "object"
        ? stripLegacyStickButtons(raw.buttons as Record<string, ArcadeButton>)
        : {};
    const sticks = parseSticks(raw.sticks);
    cachedArcade = {
      device_hint:
        typeof raw.device_hint === "string" && raw.device_hint.trim()
          ? raw.device_hint
          : DEFAULT_DEVICE_HINT,
      buttons,
      ...(sticks ? { sticks } : {}),
    };
    arcadeMtime = mtime;
    return cachedArcade;
  } catch {
    return fallback;
  }
}

export function isValidArcadeColor(color: string): boolean {
  const c = color.trim();
  if (!c) return false;
  if ((ARCADE_NAMED_COLORS as readonly string[]).includes(c.toLowerCase())) return true;
  return /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?([0-9a-fA-F]{2})?$/.test(c);
}

export function saveArcadeButtons(cfg: ArcadeButtons): void {
  const tmp = `${ARCADE_BUTTONS_PATH}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
  renameSync(tmp, ARCADE_BUTTONS_PATH);
  cachedArcade = null;
  arcadeMtime = 0;
}

export function loadMutedSessions(): string[] {
  try {
    if (!existsSync(MUTED_SESSIONS_PATH)) return [];
    const data = JSON.parse(readFileSync(MUTED_SESSIONS_PATH, "utf-8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export function loadNicknames(): Record<string, string> {
  try {
    if (!existsSync(NICKNAMES_PATH)) return {};
    const data = JSON.parse(readFileSync(NICKNAMES_PATH, "utf-8"));
    return data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

export interface SessionInfo {
  sessionId: string;
  /** The Claude process, from the registry file (its filename when the field is missing). */
  pid: number;
  name: string;
  /** "derived" when Claude made the name up from the cwd folder (`<folder>-<hex>`); never a card title. */
  nameSource: string;
  cwd: string;
  status: string;
  /** Harness entrypoint from the registry file: "cli" for terminals; "sdk-*" or "t3-code" for app-embedded (T3 Code) sessions. */
  entrypoint: string;
  /** The process start time Claude recorded (`ps lstart` in UTC), "" on older registries. */
  procStart: string;
}

/** App-embedded (T3 Code) session: older harnesses report "sdk-*", newer ones "t3-code". */
export function isSdkEntrypoint(entrypoint: string | undefined): boolean {
  const e = entrypoint ?? "";
  return e.startsWith("sdk") || e === "t3-code";
}

export function getActiveSessions(): SessionInfo[] {
  try {
    if (!existsSync(SESSIONS_DIR)) return [];
    const files: string[] = readdirSync(SESSIONS_DIR);
    const sessions: SessionInfo[] = [];
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      try {
        const data = JSON.parse(readFileSync(join(SESSIONS_DIR, f), "utf-8"));
        if (data.sessionId) {
          sessions.push({
            sessionId: data.sessionId,
            pid: Number(data.pid) || parseInt(f, 10) || 0,
            name: data.name || data.sessionId.slice(0, 12),
            nameSource: data.nameSource || "",
            cwd: data.cwd || "",
            status: data.status || "",
            entrypoint: data.entrypoint || "",
            procStart: typeof data.procStart === "string" ? data.procStart : "",
          });
        }
      } catch {
        continue;
      }
    }
    return sessions;
  } catch {
    return [];
  }
}

/**
 * True when the session is part of another session's work rather than a
 * session the owner works with, so it gets no card and no speech (#167):
 * - a Claude process started from inside another live session (a `claude -p`
 *   run from a thread's Bash tool, a script it launched). It inherits the
 *   parent's CLAUDE_CODE_ENTRYPOINT, so the registry can't tell it from a T3
 *   thread, but some ancestor process is another registered session. T3
 *   threads are children of the T3 app and tmux team sessions of the tmux
 *   server, so neither matches;
 * - a T3 thread that another thread started as its subagent.
 * Unknown (no registry entry, ps or sqlite failed) is false.
 */
export function isNestedSession(sessionId: string): boolean {
  return hasSessionAncestor(sessionId) || isT3SubagentSession(sessionId);
}

function hasSessionAncestor(sessionId: string): boolean {
  const sessions = getActiveSessions();
  if (!sessions.some((s) => s.sessionId === sessionId) || sessions.length < 2) return false;
  // lstart in UTC is the format Claude records as the registry's procStart.
  const r = spawnSync("ps", ["-axo", "pid=,ppid=,lstart="], {
    encoding: "utf-8",
    timeout: 2000,
    env: { ...process.env, TZ: "UTC" },
  });
  if (r.status !== 0 || !r.stdout) return false;
  const procs = new Map<number, { ppid: number; started: string }>();
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), started: squash(m[3]!) });
  }
  // A registry file outlives a crashed session, and its pid can be reused by
  // another process (the T3 app, a tmux server, a dev server): an entry
  // counts, for this session or as its ancestor, only while its pid is the
  // process the file recorded. No procStart (an older Claude) can't prove
  // that, so it doesn't count.
  const live = sessions.filter(
    (s) => s.procStart && procs.get(s.pid)?.started === squash(s.procStart),
  );
  const self = live.find((s) => s.sessionId === sessionId);
  if (!self) return false;
  const others = new Set(live.filter((s) => s !== self).map((s) => s.pid));
  let pid = procs.get(self.pid)?.ppid;
  for (let depth = 0; pid && pid > 1 && depth < 64; depth++) {
    if (others.has(pid)) return true;
    pid = procs.get(pid)?.ppid;
  }
  return false;
}

function squash(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

export function lookupSessionName(sessionId: string): string | null {
  const sessions = getActiveSessions();
  const match = sessions.find((s) => s.sessionId === sessionId);
  return match?.name || null;
}

/**
 * Load API keys from a .env file.
 *
 * M-19 precedence (must match scripts/load_env.sh):
 *   1. explicit process.env (never overwritten)
 *   2. .env file ($TTS_DIR/.env, then repo-root .env)
 *   3. unset
 */
export function loadEnv(): void {
  const envPaths = [join(TTS_DIR, ".env"), join(__dirname, "..", "..", ".env")];
  for (const p of envPaths) {
    if (existsSync(p)) {
      const lines = readFileSync(p, "utf-8").split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx === -1) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let value = trimmed.slice(eqIdx + 1).trim();
        value = value.replace(/^["']|["']$/g, "");
        if (key && !process.env[key]) {
          process.env[key] = value;
        }
      }
      break;
    }
  }
}
