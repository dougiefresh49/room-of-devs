/**
 * Docked mini player (chunk D + E). Appears fixed to the bottom whenever
 * something is playing or a live call is on; hidden entirely otherwise (§B1
 * principle). Playback shapes, derived from the dock model (dock.ts):
 *
 *   - PHONE: play/pause, agent label, a one-line karaoke, a speed cycle (static
 *     only — a "live" tag replaces it while streaming), and a stop ×.
 *   - MAC:   a compact "Playing on Mac" bar (no transport — Mac owns it).
 *
 * While a session is live (#220) the dock stays up between clips: a LIVE row
 * per live session names it and carries End (endLiveCall, the call view's own
 * path). When the playing clip belongs to a live session, its playback bar
 * gets the End instead of a second row.
 *
 * Tapping the body opens the expanded PlayerSheet, which carries the Mac↔phone
 * handoff device row (chunk E, item 3). This component owns the sheet's open
 * state so playback ticks stay isolated to this subtree — App never re-renders
 * on the 80ms karaoke tick.
 *
 * Talks to the AudioController only — never to <audio> directly.
 */
import { useEffect, useState } from "react";
import type { AgentView, NowPlaying } from "@room/protocol";
import { audioController } from "../audio/controller.js";
import { usePlayer } from "../audio/react.js";
import { convo, useConvo } from "../convo-state.js";
import { type LiveCall, deriveDock, deriveLiveCalls } from "../dock.js";
import { IconPause, IconPhoneOff, IconPlay } from "../icons.js";
import { endLiveCall } from "../live-actions.js";
import { Avatar } from "./Avatar.js";
import { KaraokeLine } from "./KaraokeLine.js";
import { PlayerSheet } from "./PlayerSheet.js";

interface MiniPlayerProps {
  agents: AgentView[];
  nowPlaying: NowPlaying | null;
}

export function MiniPlayer({ agents, nowPlaying }: MiniPlayerProps) {
  const player = usePlayer();
  const [expanded, setExpanded] = useState(false);
  const { liveEnding } = useConvo();
  const dock = deriveDock(player, nowPlaying, agents);
  const hasDock = !!dock;
  const liveCalls = deriveLiveCalls(agents, liveEnding);
  const dockSid = dock ? (dock.np?.sessionId ?? player.entry?.sessionId) : undefined;
  const dockLive = dockSid ? liveCalls.find((c) => c.sessionId === dockSid) : undefined;
  const liveRows = liveCalls.filter((c) => c !== dockLive);

  // Collapse the expanded sheet once nothing is playing (effect — no
  // render-phase setState). `hasDock` is a boolean, so this only fires on the
  // has→hasn't edge, not every render.
  useEffect(() => {
    if (!hasDock) setExpanded(false);
  }, [hasDock]);

  if (!dock && !liveRows.length) return null;

  const openSheet = () => {
    audioController.prime(); // §B3: prime on entry, inside this tap gesture
    setExpanded(true);
  };

  const avatarAgent = dock
    ? (dock.agent ?? {
        character: dock.character === "default" ? null : dock.character,
        name: dock.name,
      })
    : null;

  return (
    <>
      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-30 flex flex-col gap-2 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {liveRows.map((call) => (
          <div key={call.sessionId} className={BAR_CLASS}>
            <LiveBar call={call} />
          </div>
        ))}
        {dock && avatarAgent ? (
          <div className={BAR_CLASS}>
            {dock.kind === "phone" ? (
              <PhoneBar name={dock.name} avatarAgent={avatarAgent} onExpand={openSheet} />
            ) : (
              <MacBar name={dock.name} avatarAgent={avatarAgent} onExpand={openSheet} />
            )}
            {dockLive ? <EndLiveButton call={dockLive} /> : null}
          </div>
        ) : null}
      </div>

      {dock ? <PlayerSheet open={expanded} dock={dock} onClose={() => setExpanded(false)} /> : null}
    </>
  );
}

const BAR_CLASS =
  "pointer-events-auto mx-auto flex w-full max-w-xl items-center gap-2 rounded-2xl border border-line-strong bg-bg-elevated/95 px-2.5 py-2 shadow-lg backdrop-blur";

/** A live call with nothing playing: names the session, tap opens the call. */
function LiveBar({ call }: { call: LiveCall }) {
  const openCall = () => {
    // Prime inside this tap so the call's next clip / ack can autoplay (§B3).
    audioController.prime();
    audioController.primeAck();
    convo.open(call.sessionId, { asCall: true });
  };
  return (
    <>
      <button
        type="button"
        onClick={openCall}
        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
        aria-label={`Open live call with ${call.name}`}
      >
        <Avatar
          agent={call.agent}
          frame="idle"
          className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-surface-strong text-[11px] font-semibold text-fg-muted"
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-semibold text-fg">{call.name}</span>
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
            <span
              className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent"
              aria-hidden="true"
            />
            {call.muted ? "Live call · muted" : "Live call on"}
          </span>
        </span>
      </button>
      <EndLiveButton call={call} />
    </>
  );
}

/** End the session's live call from the dock — the call view's End path. */
function EndLiveButton({ call }: { call: LiveCall }) {
  return (
    <button
      type="button"
      onClick={() => void endLiveCall(call.sessionId)}
      aria-label={`End live call with ${call.name}`}
      className="grid size-9 shrink-0 place-items-center rounded-full bg-danger text-white transition-transform active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger [&_svg]:size-4"
    >
      <IconPhoneOff />
    </button>
  );
}

function PhoneBar({
  name,
  avatarAgent,
  onExpand,
}: {
  name: string;
  avatarAgent: Pick<AgentView, "character" | "name">;
  onExpand: () => void;
}) {
  const player = usePlayer();
  const playing = player.status === "playing";
  const loading = player.status === "loading";

  return (
    <>
      <button
        type="button"
        onClick={() => audioController.toggle()}
        aria-label={playing ? "Pause" : "Play"}
        className="grid size-10 shrink-0 place-items-center rounded-full bg-accent text-bg transition-colors hover:bg-accent/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent [&_svg]:size-5"
      >
        {loading ? (
          <span className="size-4 animate-spin rounded-full border-2 border-bg/40 border-t-bg" />
        ) : playing ? (
          <IconPause />
        ) : (
          <IconPlay />
        )}
      </button>

      <button
        type="button"
        onClick={onExpand}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
        aria-label="Open player"
      >
        <Avatar
          agent={avatarAgent}
          frame={playing ? "speaking" : "idle"}
          className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-lg bg-surface-strong text-[11px] font-semibold text-fg-muted"
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[11px] font-medium text-fg-muted">{name}</span>
          <KaraokeLine
            text={player.text}
            alignment={player.alignment}
            elapsedMs={player.elapsedMs}
            pendingTap={player.status === "pending-tap"}
          />
        </span>
      </button>

      {!player.live ? (
        <button
          type="button"
          onClick={() => audioController.cycleSpeed()}
          aria-label={`Playback speed ${player.speed}×`}
          className="shrink-0 rounded-lg border border-line-strong px-2 py-1 text-xs font-semibold tabular-nums text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {player.speed}×
        </button>
      ) : (
        <span className="shrink-0 rounded-lg bg-accent/15 px-2 py-1 text-[11px] font-semibold text-accent">
          live
        </span>
      )}

      <button
        type="button"
        onClick={() => audioController.stop()}
        aria-label="Stop"
        className="grid size-9 shrink-0 place-items-center rounded-lg text-fg-faint transition-colors hover:bg-surface-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          className="size-5"
          aria-hidden="true"
        >
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </>
  );
}

function MacBar({
  name,
  avatarAgent,
  onExpand,
}: {
  name: string;
  avatarAgent: Pick<AgentView, "character" | "name">;
  onExpand: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onExpand}
      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
      aria-label="Open player — move to phone"
    >
      <Avatar
        agent={avatarAgent}
        frame="speaking"
        className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-surface-strong text-[11px] font-semibold text-fg-muted"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold text-fg">{name}</span>
        <span className="text-[11px] font-medium text-fg-muted">
          Playing on Mac · tap to move here
        </span>
      </span>
      <span className="mr-1 flex shrink-0 items-end gap-0.5" aria-hidden="true">
        <span className="h-2 w-0.5 rounded bg-accent/70" />
        <span className="h-3.5 w-0.5 rounded bg-accent/70" />
        <span className="h-2.5 w-0.5 rounded bg-accent/70" />
      </span>
    </button>
  );
}
