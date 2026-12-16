/**
 * Room state as broadcast to every UI: the PanelSnapshot and its parts.
 *
 * This package is the single wire contract — the daemon builds these shapes
 * (state-watch.ts / audio.ts re-export from here) and both UIs consume them.
 * Schemas are non-strict on purpose: unknown keys pass through, so additive
 * server changes never break an older client.
 */
import * as v from "valibot";

export const SessionStateSchema = v.picklist(["working", "hand_raised", "speaking", "idle"]);
export type SessionState = v.InferOutput<typeof SessionStateSchema>;

/** Word-level karaoke timings from ElevenLabs: [word, startMs][]. */
export const AlignmentTuplesSchema = v.array(v.tuple([v.string(), v.number()]));
export type AlignmentTuples = v.InferOutput<typeof AlignmentTuplesSchema>;

export const NowPlayingSchema = v.object({
  sessionId: v.string(),
  text: v.string(),
  startedAt: v.string(),
  approxCharsPerSec: v.number(),
  alignment: v.optional(AlignmentTuplesSchema),
  /** Post-EL atempo factor only (1.0 when none). Content timeline = wall * rate. */
  playbackRate: v.optional(v.number()),
  /** Short summary of the clip from the Gemini rewrite (absent on fallback and ack clips). */
  title: v.optional(v.string()),
  /** The pre-Gemini original message (what the agent actually wrote). */
  rawText: v.optional(v.string()),
  /** Present once playback finished; the file lingers as "last spoken". */
  endedAt: v.optional(v.string()),
  /** "ack" = off-stage prompt acknowledgment; "live" = live-mode clip. */
  kind: v.optional(v.picklist(["ack", "update", "live"])),
  /** Grant-to-phone: phone plays this exact replay file; Mac stays quiet. */
  output: v.optional(v.picklist(["mac", "phone"])),
  replayFile: v.optional(v.string()),
  grantId: v.optional(v.string()),
  /** false while the replay file is still growing (phone live-streams it). */
  synthesisComplete: v.optional(v.boolean()),
  /** Set only by the phone's phone_done (endedAt has other writers); ends
   *  the daemon's playback-window wait early. */
  phoneDoneAt: v.optional(v.string()),
});
export type NowPlaying = v.InferOutput<typeof NowPlayingSchema>;

/** Live mode (intermediate narration) — null on AgentView when off. */
export const AgentLiveSchema = v.object({
  on: v.boolean(),
  toolCount: v.number(),
  turnStartedAt: v.nullable(v.string()),
  lastActivity: v.nullable(v.object({ label: v.string(), at: v.string() })),
  /** Live-narration mute — watch text, no auto synthesis. Additive; default false. */
  muted: v.optional(v.boolean()),
  /** Heartbeat for emitted/held intermediate text (ISO). Additive; default null. */
  lastEmitAt: v.optional(v.nullable(v.string())),
});
export type AgentLive = v.InferOutput<typeof AgentLiveSchema>;

export const AgentViewSchema = v.object({
  sessionId: v.string(),
  name: v.string(),
  label: v.string(),
  state: SessionStateSchema,
  raisedAt: v.nullable(v.string()),
  character: v.nullable(v.string()),
  /**
   * Project name: the repo a session runs in, with worktree checkouts mapped
   * to their main repo's folder name (T3 project root for SDK cards). The
   * key project_voices.json uses. Additive; older readers default null.
   */
  project: v.optional(v.nullable(v.string())),
  /** T3 Code thread title for SDK cards. Additive; readers default null. */
  threadTitle: v.optional(v.nullable(v.string())),
  /** Last hook touch (prompt or stop) from the state file. Additive; readers default null. */
  lastActivityAt: v.optional(v.nullable(v.string())),
  raisedCount: v.number(),
  supersededCount: v.number(),
  muted: v.boolean(),
  isTeam: v.boolean(),
  /** First ~120 chars of the grant target (newest-by-basename queue item). */
  queuedPreview: v.nullable(v.string()),
  /** team_map.json presence only — no tmux probes on snapshot builds. */
  injectable: v.boolean(),
  /** SDK-harness (T3 Code) session. Additive — readers default false. */
  sdk: v.optional(v.boolean()),
  /**
   * A site card: a local tool or page that POSTs text to `/say` (#204). Never
   * replyable; live on means autoplay to the phone. Additive; readers default false.
   */
  site: v.optional(v.boolean()),
  /**
   * T3 driver of a non-Claude T3 thread ("codex", "antigravity", "cursor"): a
   * display card read from T3's store. It fires no hooks, so it never speaks
   * or takes replies. Additive; absent on every other card.
   */
  provider: v.optional(v.string()),
  /** Reply capability across team inject and provisioned SDK dispatch. */
  replyable: v.optional(v.boolean()),
  live: v.nullable(AgentLiveSchema),
  /**
   * The most recent turn's speech failed: this session's newest queue item
   * landed in failed/ after its newest played/ and queued items, and no new
   * prompt has started since. Additive; readers default false.
   */
  failed: v.optional(v.boolean()),
});
export type AgentView = v.InferOutput<typeof AgentViewSchema>;

/** Fresh (<30s) reply-ack event for the phone; client keys on `at`. */
export const PhoneAckSchema = v.object({
  sessionId: v.string(),
  /** "<voiceId>/<basename>.mp3" under sounds/phrases, or null (chip only). */
  ackFile: v.nullable(v.string()),
  character: v.nullable(v.string()),
  at: v.string(),
});
export type PhoneAck = v.InferOutput<typeof PhoneAckSchema>;

/**
 * A T3 thread whose card was cleaned when the thread was settled (#102), from
 * the daemon's t3_settled.json record. The phone lists these (#134), and each
 * card plays the thread's latest message on tap, never automatically (#166).
 */
export const SettledSessionViewSchema = v.object({
  sessionId: v.string(),
  threadId: v.string(),
  /** T3 thread title at cleanup. */
  title: v.string(),
  /** The card's name at cleanup (used to hide a hidden dev's thread). */
  name: v.string(),
  character: v.nullable(v.string()),
  project: v.nullable(v.string()),
  /** ISO time the card was cleaned. */
  cleanedAt: v.string(),
  /**
   * queue/ still holds an unheard update for this session (#166): play it
   * with `grant`, billed once as on Active. Optional, so an older daemon's
   * snapshot still parses (absent reads as false).
   */
  queued: v.optional(v.boolean()),
});
export type SettledSessionView = v.InferOutput<typeof SettledSessionViewSchema>;

export const PanelSnapshotSchema = v.object({
  /**
   * Daemon-local monotonic revision, stamped per snapshot build (Phase 0,
   * additive — optional so pre-revision payloads still validate). A client
   * must ignore any snapshot whose rev is lower than one it already applied.
   */
  rev: v.optional(v.number()),
  /**
   * Daemon boot epoch (Phase 2, additive). rev restarts from 0 when the
   * daemon restarts; clients gate staleness on (epoch, rev) — a changed
   * epoch resets the rev baseline, an unchanged epoch keeps ordering across
   * client reconnects. Absent (pre-epoch daemon) → treat revs as
   * connection-scoped and reset the baseline on every reconnect.
   */
  epoch: v.optional(v.number()),
  /**
   * Wire-contract version (additive). Stamped by the daemon; clients compare
   * against PROTOCOL_VERSION and surface a non-blocking banner on mismatch.
   * Absent (pre-version daemon) → no mismatch flag.
   */
  protocolVersion: v.optional(v.number()),
  agents: v.array(AgentViewSchema),
  nowPlaying: v.nullable(NowPlayingSchema),
  roomHeld: v.boolean(),
  triageFocus: v.nullable(v.string()),
  /** pause.sh's SIGSTOP flag — panel freezes the mouth and shows resume. */
  paused: v.boolean(),
  phoneAck: v.nullable(PhoneAckSchema),
  /** Queue items in failed/ — synthesis/playback failures the user should see. */
  failedCount: v.optional(v.number()),
  /**
   * Recently settled T3 threads, newest cleanedAt first, bounded by the
   * record's 3-day TTL. Excludes any session that has a card in `agents`.
   * Additive; readers default to [].
   */
  settled: v.optional(v.array(SettledSessionViewSchema)),
});
export type PanelSnapshot = v.InferOutput<typeof PanelSnapshotSchema>;
