import { watch } from "chokidar";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join, basename } from "path";
import {
  STATE_DIR,
  QUEUE_DIR,
  PLAYED_DIR,
  FAILED_DIR,
  TTS_DIR,
  SESSION_VOICES_PATH,
  PROJECT_VOICES_PATH,
  NICKNAMES_PATH,
  loadMutedSessions,
  loadNicknames,
} from "./config.js";
import { getCharacter } from "./dynamic-response.js";
import { isSiteSessionId } from "./site-id.js";
import { projectNameForDir, projectsForSessions, resolveEffectiveVoices } from "./session-voice.js";
import type { SessionState } from "./state.js";
import type { NowPlaying } from "./protocol/index.js";
import { NOW_PLAYING_PATH } from "./now-playing.js";
import { log } from "./logger.js";
import { TEAM_MAP_PATH, teamSessionIds } from "./team-map.js";
import { TRIAGE_PATH, readTriageFocus } from "./triage.js";
import {
  LIVE_SESSIONS_PATH,
  PHONE_ACK_PATH,
  loadLiveSessions,
  readFreshPhoneAck,
  type LiveEntry,
  type LiveMap,
  type PhoneAck,
} from "./live-mode.js";
import { T3_AUTH_REV_PATH, invalidateT3BearerCache, t3ReplyProvisioned } from "./t3-reply.js";
import { T3_SETTLED_PATH, loadSettledSessions } from "./t3-settled.js";
import type { T3ProviderThread } from "./t3-thread-state.js";
import {
  isProviderSession,
  pollProviderRows,
  providerCardId,
  providerRows,
  providerRowsLoaded,
} from "./t3-provider.js";
import { watchProviderTurns } from "./t3-provider-turns.js";

const HOLD_ROOM_PATH = join(TTS_DIR, ".hold-room.json");
const PAUSED_FLAG_PATH = join(TTS_DIR, ".playback-paused");

// Wire shapes live in the shared protocol package (packages/protocol in the
// repo; staged into src/protocol/ by tts-server.sh). Re-exported so existing
// daemon imports keep working.
import type { AgentView, PanelSnapshot, SettledSessionView } from "./protocol/index.js";
import { PROTOCOL_VERSION } from "./protocol/index.js";
export type { AgentView, PanelSnapshot };

/** Daemon-local monotonic snapshot revision — stamped on every build so
 *  clients can drop stale/replayed frames (bootstrap vs stream ordering). */
let snapshotRev = 0;

/** Boot epoch: rev restarts with the process, so clients gate staleness on
 *  (epoch, rev) — reset their rev baseline only when the epoch changes. */
const snapshotEpoch = Date.now();

// One memoized snapshot per revision: every subscriber (WS broadcast, each
// SSE client, /snapshot GETs, command validation via sessionInSnapshot) used
// to rebuild the whole thing independently. The cache is invalidated by any
// watched-file event; the short TTL bounds staleness from the few inputs the
// watcher doesn't cover (queue/ churn, muted list).
let cachedSnapshot: PanelSnapshot | null = null;
let cachedSnapshotAt = 0;
const SNAPSHOT_TTL_MS = 2000;

export function invalidateSnapshot(): void {
  cachedSnapshot = null;
}

/** Invalidate memoized snapshot and notify subscribers (e.g. after failed/). */
export function bumpSnapshot(): void {
  scheduleNotify();
}

/**
 * Fresh (never-memoized) snapshot for AUTHORIZATION decisions — command
 * validation must not accept a session the watcher/TTL hasn't expired yet
 * (e.g. grant to a just-killed session would re-bill a dead card's queue).
 * Presentation paths keep using the memoized buildPanelSnapshot().
 */
export function buildPanelSnapshotFresh(): PanelSnapshot {
  invalidateSnapshot();
  return buildPanelSnapshot();
}

interface StateFile {
  sessionId: string;
  name: string;
  state: SessionState;
  raisedAt: string | null;
  updatedAt: string;
  sdk?: boolean;
}

type NotifyCallback = () => void;

const subscribers = new Set<NotifyCallback>();
let watcher: ReturnType<typeof watch> | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

const DEBOUNCE_MS = 150;

function safe(fn: () => void): void {
  try {
    fn();
  } catch (err: any) {
    log("state-watch", `callback error: ${err?.message ?? err}`);
  }
}

function notify(): void {
  for (const cb of subscribers) safe(() => cb());
}

function scheduleNotify(): void {
  invalidateSnapshot();
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    notify();
  }, DEBOUNCE_MS);
}

/** Milliseconds since the session's state file was last touched by a hook;
 *  null when the file is missing/unreadable. Spawn busy-checks use this to
 *  ignore ghost cards from sessions that died without a SessionEnd hook. */
export function sessionStateAgeMs(sessionId: string): number | null {
  const state = readStateFile(sessionId);
  if (!state) return null;
  const age = Date.now() - new Date(state.updatedAt).getTime();
  return Number.isFinite(age) ? age : null;
}

function readStateFile(sessionId: string): StateFile | null {
  try {
    const p = join(STATE_DIR, `${sessionId}.json`);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf-8")) as StateFile;
  } catch {
    return null;
  }
}

// Per-build directory indexes. queue/ and played/ used to be re-scanned PER
// AGENT on every snapshot build (played/ at 442 entries x 6 agents x every
// SSE client = the hotspot the refactor audit flagged); now each dir is read
// once per build and agents look up their `-cc-<short>.json` suffix group.

/**
 * "<anything>-cc-<shortSession>.json" → shortSession (12 chars of the session
 * id, hyphens included). Exactly mirrors the old endsWith(`-cc-${short}.json`)
 * suffix match, case sensitivity included — a regex hex class would miss the
 * UUID's embedded hyphen.
 */
function ccShortSession(f: string): string | null {
  if (!f.endsWith(".json")) return null;
  const idx = f.lastIndexOf("-cc-");
  if (idx < 0) return null;
  const key = f.slice(idx + 4, -5);
  return key.length === 12 ? key : null;
}

function indexQueueDir(): Map<string, string[]> {
  // shortSession → queue basenames, sorted ascending (newest = last).
  const bySession = new Map<string, string[]>();
  try {
    if (!existsSync(QUEUE_DIR)) return bySession;
    for (const f of readdirSync(QUEUE_DIR).sort()) {
      const key = ccShortSession(f);
      if (!key) continue;
      const list = bySession.get(key) ?? [];
      list.push(f);
      bySession.set(key, list);
    }
  } catch {
    /* empty index */
  }
  return bySession;
}

/**
 * Enqueue time from a queue basename ("<epochSec>-<ms>-cc-<short>.json"), in
 * ms. Numeric, not lexical: the TS writers don't zero-pad the ms field. NaN
 * when the name doesn't carry one.
 */
function queueNameTs(f: string): number {
  const m = /^(\d+)-(\d+)-/.exec(f);
  return m ? Number(m[1]) * 1000 + Number(m[2]) : Number.NaN;
}

function newestNameTs(names: readonly string[] | undefined): number {
  let newest = Number.NEGATIVE_INFINITY;
  for (const f of names ?? []) {
    const ts = queueNameTs(f);
    if (ts > newest) newest = ts;
  }
  return newest;
}

interface PlayedIndexEntry {
  /** Played-file mtimes (unsorted; callers compare thresholds). */
  mtimes: number[];
  /** Newest enqueue time by basename; -Infinity when none parse. */
  newestTs: number;
}

function indexPlayedDir(): Map<string, PlayedIndexEntry> {
  const bySession = new Map<string, PlayedIndexEntry>();
  try {
    if (!existsSync(PLAYED_DIR)) return bySession;
    for (const f of readdirSync(PLAYED_DIR)) {
      const key = ccShortSession(f);
      if (!key) continue;
      try {
        const mtime = statSync(join(PLAYED_DIR, f)).mtimeMs;
        const entry = bySession.get(key) ?? { mtimes: [], newestTs: Number.NEGATIVE_INFINITY };
        entry.mtimes.push(mtime);
        const ts = queueNameTs(f);
        if (ts > entry.newestTs) entry.newestTs = ts;
        bySession.set(key, entry);
      } catch {
        /* skip unreadable file */
      }
    }
  } catch {
    /* empty index */
  }
  return bySession;
}

/** shortSession → newest failed/ enqueue time. One readdir, no stats. */
function indexFailedDir(): Map<string, number> {
  const bySession = new Map<string, number>();
  try {
    if (!existsSync(FAILED_DIR)) return bySession;
    for (const f of readdirSync(FAILED_DIR)) {
      const key = ccShortSession(f);
      if (!key) continue;
      const ts = queueNameTs(f);
      if (ts > (bySession.get(key) ?? Number.NEGATIVE_INFINITY)) bySession.set(key, ts);
    }
  } catch {
    /* empty index */
  }
  return bySession;
}

/**
 * The most recent turn's speech failed: the newest failed/ item is newer than
 * anything played or still queued, and no prompt has started since. A prompt
 * flips the raw state to "working", which holds until that turn's Stop
 * enqueues a newer item, so a working state file always reads not-failed.
 */
export function lastTurnFailed(
  rawState: SessionState,
  newestFailedTs: number | undefined,
  newestPlayedTs: number,
  newestQueuedTs: number,
): boolean {
  if (rawState === "working") return false;
  if (newestFailedTs === undefined || !Number.isFinite(newestFailedTs)) return false;
  return newestFailedTs > newestPlayedTs && newestFailedTs > newestQueuedTs;
}

/**
 * Preview of the item a grant would speak — same newest-by-basename rule as
 * grant_floor.sh (~line 165): sort by basename ascending, take the last.
 */
function queuedPreviewFrom(queued: string[] | undefined): string | null {
  if (!queued || queued.length === 0) return null;
  try {
    const newest = queued[queued.length - 1];
    const raw = JSON.parse(readFileSync(join(QUEUE_DIR, newest), "utf-8")) as {
      text?: unknown;
    };
    if (typeof raw?.text !== "string" || !raw.text) return null;
    return raw.text.slice(0, 120);
  } catch {
    return null;
  }
}

function countSupersededFrom(playedMtimes: number[] | undefined, raisedAt: string | null): number {
  if (!raisedAt || !playedMtimes) return 0;
  const threshold = Date.parse(raisedAt);
  if (Number.isNaN(threshold)) return 0;
  let count = 0;
  for (const mtime of playedMtimes) if (mtime > threshold) count++;
  return count;
}

function readRoomStates(): { sessionId: string; state: StateFile }[] {
  const out: { sessionId: string; state: StateFile }[] = [];
  if (!existsSync(STATE_DIR)) return out;
  for (const f of readdirSync(STATE_DIR)) {
    if (!f.endsWith(".json")) continue;
    const sessionId = f.slice(0, -5);
    const state = readStateFile(sessionId);
    if (state) out.push({ sessionId, state });
  }
  return out;
}

export function buildSnapshot(): AgentView[] {
  const muted = new Set(loadMutedSessions());
  const teamIds = teamSessionIds();
  const nicknames = loadNicknames();
  const liveMap = loadLiveSessions();
  const queueIndex = indexQueueDir();
  const playedIndex = indexPlayedDir();
  const failedIndex = indexFailedDir();
  const t3Provisioned = t3ReplyProvisioned();
  const agents: AgentView[] = [];

  try {
    const room = readRoomStates();
    // One batch for the whole room (registry cwds + at most two T3 queries), shared by
    // each card's project and its voice. See session-voice.ts.
    const projects = projectsForSessions(
      room.map(({ sessionId, state }) => ({ sessionId, sdk: state.sdk === true })),
    );
    const voices = resolveEffectiveVoices(
      room.map((r) => r.sessionId),
      projects,
    );
    for (const { sessionId, state } of room) {
      // A T3 subagent thread is its parent's work, not a card (#167). Its
      // session can reach T3's store after its first hook made a card.
      if (projects.get(sessionId)?.subagent) continue;
      const shortSession = sessionId.slice(0, 12);
      const voiceId = voices.get(sessionId)?.voiceId;
      const character = voiceId ? getCharacter(voiceId) : null;
      const sessionProject = projects.get(sessionId);
      const played = playedIndex.get(shortSession);

      const displayName = state.name || shortSession;
      // A killed turn (usage limit, crash) never fires the Stop hook, so
      // "working" can stick forever. Hooks refresh updatedAt on every prompt
      // and stop; a working state untouched for 90+ min is presented as idle
      // (display-only demotion — the file is left alone for late hooks).
      let shownState = state.state;
      if (shownState === "working") {
        const age = Date.now() - new Date(state.updatedAt).getTime();
        if (Number.isFinite(age) && age > 90 * 60 * 1000) shownState = "idle";
      }
      const inTeam = teamIds.has(sessionId);
      const liveEntry = liveMap[sessionId];
      agents.push({
        sessionId,
        name: displayName,
        label: nicknames[sessionId] ?? displayName,
        state: shownState,
        raisedAt: state.raisedAt ?? null,
        character: character?.name ?? null,
        project: sessionProject?.project ?? null,
        // T3 cards all read "<repo>-<hex>"; the thread title tells them apart.
        ...(sessionProject?.threadTitle ? { threadTitle: sessionProject.threadTitle } : {}),
        lastActivityAt: state.updatedAt ?? null,
        raisedCount: queueIndex.get(shortSession)?.length ?? 0,
        supersededCount: countSupersededFrom(played?.mtimes, state.raisedAt ?? null),
        muted: muted.has(sessionId),
        isTeam: inTeam,
        queuedPreview: queuedPreviewFrom(queueIndex.get(shortSession)),
        injectable: inTeam,
        sdk: state.sdk === true,
        ...(isSiteSessionId(sessionId) ? { site: true } : {}),
        replyable: inTeam || (state.sdk === true && t3Provisioned),
        live: liveView(liveEntry),
        failed: lastTurnFailed(
          state.state,
          failedIndex.get(shortSession),
          played?.newestTs ?? Number.NEGATIVE_INFINITY,
          newestNameTs(queueIndex.get(shortSession)),
        ),
      });
    }
  } catch (err: any) {
    log("state-watch", `buildSnapshot failed: ${err?.message ?? err}`);
  }

  try {
    // A thread that switched over from Claude keeps its Claude card (#192).
    const roomIds = new Set(agents.map((a) => a.sessionId));
    const threads = providerRows(PROVIDER_POLL_MS).filter(
      (t) => !(t.claudeSids ?? []).some((sid) => roomIds.has(sid)),
    );
    mergeProviderCards(agents, threads, muted, nicknames, t3Provisioned, liveMap);
  } catch (err: any) {
    log("state-watch", `provider cards failed: ${err?.message ?? err}`);
  }

  return agents;
}

/** A card's live block from its live_sessions.json entry; null when off. */
function liveView(entry: LiveEntry | undefined): AgentView["live"] {
  return entry?.on
    ? {
        on: true,
        toolCount: entry.toolCount ?? 0,
        turnStartedAt: entry.turnStartedAt ?? null,
        lastActivity: entry.lastActivity ?? null,
        muted: entry.muted === true,
        lastEmitAt: entry.lastEmitAt ?? null,
      }
    : null;
}

/**
 * Cards for T3 threads on other providers (codex, antigravity, cursor). Their
 * finished turns queue speech through the daemon's own turn watcher (#224),
 * which writes a state file like a hook would; that file's card (built above
 * with the queue counts, live entry and failed flag) is kept and given the
 * thread's title, project, voice and provider. A thread with no state file
 * gets a plain card. Working comes from T3 either way: no hook reports it.
 */
function mergeProviderCards(
  agents: AgentView[],
  threads: T3ProviderThread[],
  muted: Set<string>,
  nicknames: Record<string, string>,
  t3Provisioned: boolean,
  liveMap: LiveMap,
): void {
  const ids = new Set(threads.map((t) => providerCardId(t.threadId)));
  // A state file whose thread left the poll (settled, archived) is no card.
  for (let i = agents.length - 1; i >= 0; i--) {
    const sid = agents[i].sessionId;
    if (isProviderSession(sid) && providerRowsLoaded() && !ids.has(sid)) agents.splice(i, 1);
  }
  if (threads.length === 0) return;
  const projects = new Map(
    threads.map((t) => [
      providerCardId(t.threadId),
      {
        project: (t.root ? projectNameForDir(t.root) : null) || t.project || null,
        threadTitle: t.title,
        subagent: false,
      },
    ]),
  );
  const voices = resolveEffectiveVoices([...projects.keys()], projects);
  const byId = new Map(agents.map((a) => [a.sessionId, a]));
  for (const t of threads) {
    const sessionId = providerCardId(t.threadId);
    const voiceId = voices.get(sessionId)?.voiceId;
    const name = t.title || t.threadId.slice(0, 12);
    const fields = {
      name,
      label: nicknames[sessionId] ?? name,
      character: (voiceId ? getCharacter(voiceId)?.name : null) ?? null,
      project: projects.get(sessionId)?.project ?? null,
      threadTitle: t.title || null,
      provider: t.driver,
      sdk: false,
      injectable: false,
      replyable: t3Provisioned,
    };
    const card = byId.get(sessionId);
    if (card) {
      Object.assign(card, fields);
      if (t.active && (card.state === "idle" || card.state === "working")) card.state = "working";
      else if (!t.active && card.state === "working") card.state = "idle";
      if (t.updatedAt && (!card.lastActivityAt || t.updatedAt > card.lastActivityAt)) {
        card.lastActivityAt = t.updatedAt;
      }
      continue;
    }
    agents.push({
      sessionId,
      ...fields,
      state: t.active ? "working" : "idle",
      raisedAt: null,
      lastActivityAt: t.updatedAt,
      raisedCount: 0,
      supersededCount: 0,
      muted: muted.has(sessionId),
      isTeam: false,
      queuedPreview: null,
      live: liveView(liveMap[sessionId]),
    });
  }
}

/**
 * Threads on other providers change in T3's store, not in ours: the poll
 * reads it and owns the rows, so a snapshot build never spawns sqlite for
 * them (builds run on every watched-file event). Each poll also runs the
 * turn watcher, which raises hands and queues finished turns (#224).
 */
const PROVIDER_POLL_MS = 5_000;
let providerPoll: ReturnType<typeof setInterval> | null = null;
let providerFingerprint = "";

function pollProviderThreads(): void {
  const rows = pollProviderRows();
  if (!rows) return;
  try {
    // A thread that switched over from Claude while its Claude card is still
    // up shows that card instead (#192), so it raises no hand of its own.
    watchProviderTurns(
      rows.filter(
        (t) => !(t.claudeSids ?? []).some((sid) => existsSync(join(STATE_DIR, `${sid}.json`))),
      ),
    );
  } catch (err: any) {
    log("state-watch", `provider turn watch failed: ${err?.message ?? err}`);
  }
  const print = rows
    .map((t) => `${t.threadId}|${t.active}|${t.updatedAt}|${t.title}|${t.claudeSids?.join(",")}`)
    .sort()
    .join("\n");
  const changed = print !== providerFingerprint;
  providerFingerprint = print;
  if (changed) scheduleNotify();
}

export function readNowPlaying(): NowPlaying | null {
  try {
    if (!existsSync(NOW_PLAYING_PATH)) return null;
    const raw = JSON.parse(readFileSync(NOW_PLAYING_PATH, "utf-8")) as NowPlaying;
    if (!raw?.sessionId || typeof raw.text !== "string") return null;
    return raw;
  } catch {
    return null;
  }
}

export function isRoomHeld(): boolean {
  return existsSync(HOLD_ROOM_PATH);
}

function countFailedItems(): number {
  if (!existsSync(FAILED_DIR)) return 0;
  try {
    return readdirSync(FAILED_DIR).filter((name) => name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

/**
 * Settled sessions whose record has no project -> their T3 project, and when
 * it was looked up. A found project is kept; a null (no T3 row, or the query
 * failed) is retried after SETTLED_PROJECT_RETRY_MS.
 */
const settledProjectMemo = new Map<string, { project: string | null; at: number }>();
const SETTLED_PROJECT_RETRY_MS = 5 * 60_000;

/**
 * Settled T3 threads for the phone's Settled tab (#134), read from the one
 * settled record (#102). Bounded by that record's 3-day TTL, no count cap;
 * newest cleanedAt first. A session with a card in the room is left out: a
 * restored card belongs on Active.
 */
function buildSettled(agents: AgentView[]): SettledSessionView[] {
  const inRoom = new Set(agents.map((a) => a.sessionId));
  const queue = indexQueueDir();
  const entries = Object.values(loadSettledSessions()).filter((e) => !inRoom.has(e.sessionId));
  // A record saved without a project (before #168, or when T3 couldn't say)
  // reads it from the thread's T3 project, once per session: a settled
  // thread's project doesn't change, and a per-build lookup would evict the
  // room's batch from the one T3 project cache. sdk:false skips the
  // active-thread label query, which a settled thread never matches.
  const missing = entries.filter((e) => typeof e.project !== "string").map((e) => e.sessionId);
  for (const id of [...settledProjectMemo.keys()]) {
    if (!missing.includes(id)) settledProjectMemo.delete(id);
  }
  const now = Date.now();
  const unknown = missing.filter((id) => {
    const hit = settledProjectMemo.get(id);
    return !hit || (hit.project === null && now - hit.at > SETTLED_PROJECT_RETRY_MS);
  });
  if (unknown.length > 0) {
    const found = projectsForSessions(unknown.map((sessionId) => ({ sessionId, sdk: false })));
    for (const id of unknown) {
      settledProjectMemo.set(id, { project: found.get(id)?.project ?? null, at: now });
    }
  }
  return entries
    .map((e) => ({
      sessionId: e.sessionId,
      threadId: e.threadId,
      title: e.title,
      name: e.name,
      character: typeof e.character === "string" ? e.character : null,
      project:
        typeof e.project === "string"
          ? e.project
          : (settledProjectMemo.get(e.sessionId)?.project ?? null),
      cleanedAt: e.cleanedAt,
      // An unheard update still waits in queue/ (#166): the card grants it.
      queued: (queue.get(e.sessionId.slice(0, 12))?.length ?? 0) > 0,
    }))
    .sort((a, b) => (Date.parse(b.cleanedAt) || 0) - (Date.parse(a.cleanedAt) || 0));
}

export function buildPanelSnapshot(): PanelSnapshot {
  const now = Date.now();
  if (cachedSnapshot && now - cachedSnapshotAt < SNAPSHOT_TTL_MS) {
    return cachedSnapshot;
  }
  const agents = buildSnapshot();
  cachedSnapshot = {
    rev: ++snapshotRev,
    epoch: snapshotEpoch,
    protocolVersion: PROTOCOL_VERSION,
    agents,
    nowPlaying: readNowPlaying(),
    roomHeld: isRoomHeld(),
    triageFocus: readTriageFocus(),
    paused: existsSync(PAUSED_FLAG_PATH),
    phoneAck: readFreshPhoneAck(),
    failedCount: countFailedItems(),
    settled: buildSettled(agents),
  };
  cachedSnapshotAt = now;
  return cachedSnapshot;
}

export function subscribe(cb: NotifyCallback): () => void {
  subscribers.add(cb);
  startStateWatch();
  return () => {
    subscribers.delete(cb);
  };
}

export function startStateWatch(): void {
  if (watcher) return;
  try {
    // Root-level files (.triage.json etc.) are replaced via atomic tmp+rename,
    // which orphans a per-FILE watch (new inode). Watch their parent DIRECTORY
    // shallowly instead and filter by basename — directory watches survive
    // rename-replacement.
    const ROOT_FILES = new Set(
      [
        TEAM_MAP_PATH,
        NOW_PLAYING_PATH,
        HOLD_ROOM_PATH,
        TRIAGE_PATH,
        // Voice + nickname changes must re-broadcast or the panel shows the
        // old character until an unrelated state change comes along.
        SESSION_VOICES_PATH,
        PROJECT_VOICES_PATH,
        NICKNAMES_PATH,
        PAUSED_FLAG_PATH,
        LIVE_SESSIONS_PATH,
        PHONE_ACK_PATH,
        T3_AUTH_REV_PATH,
        // Settled list (#134): the reaper records, the restore pass drops.
        T3_SETTLED_PATH,
      ].map((p) => basename(p)),
    );
    // queue/ too: a settled thread has no card whose state write would
    // rebuild the snapshot, so its `queued` flag follows the queue (#166).
    const relevant = (path: string) =>
      path.startsWith(STATE_DIR) ||
      path.startsWith(FAILED_DIR) ||
      (path.startsWith(QUEUE_DIR) && ccShortSession(basename(path)) !== null) ||
      ROOT_FILES.has(basename(path));
    watcher = watch([STATE_DIR, TTS_DIR, FAILED_DIR, QUEUE_DIR], {
      ignoreInitial: true,
      depth: 0,
    });
    const onChange = (path: string): void => {
      if (!relevant(path)) return;
      if (basename(path) === basename(T3_AUTH_REV_PATH)) invalidateT3BearerCache();
      scheduleNotify();
    };
    if (!providerPoll) {
      providerPoll = setInterval(pollProviderThreads, PROVIDER_POLL_MS);
      providerPoll.unref?.();
    }
    watcher.on("add", onChange);
    watcher.on("change", onChange);
    watcher.on("unlink", onChange);
    watcher.on("error", (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      log("state-watch", `watcher error: ${msg}`);
    });
  } catch (err: any) {
    log("state-watch", `start failed: ${err?.message ?? err}`);
  }
}

export function stopStateWatch(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (providerPoll) {
    clearInterval(providerPoll);
    providerPoll = null;
  }
  if (watcher) {
    watcher.close().catch(() => {});
    watcher = null;
  }
}
