/**
 * The Settled tab (#134, #166): T3 threads settled in T3 Code, from the
 * snapshot's `settled` list (the daemon's t3_settled.json record, 3-day TTL,
 * newest first). Cards: avatar, thread title, project chip, "settled N ago",
 * and one play button that plays the thread's latest message on tap, never
 * automatically. App resolves which play it is, in this order:
 *   - "Play update": queue/ still holds an unheard update; a normal grant,
 *     billed once as on Active.
 *   - "Replay last": replay/ holds a saved clip; plays on the phone, free.
 *   - "Play latest": neither; the daemon synthesizes the thread's last
 *     assistant message from T3 Code's store (billable).
 * A billable play disables its button while the request is pending. No chat,
 * reply or live: the session is gone.
 */
import type { SettledSessionView } from "@room/protocol";
import { IconPlay, IconSparkle, ProjectChip } from "@room/ui";
import { timeAgo } from "../time.js";
import { Avatar } from "./Avatar.js";

/** Which play a settled card offers (see the header comment for the order). */
export type SettledPlay = "update" | "replay" | "latest";

// The sparkle marks the plays that synthesize (billed), the play icon the
// free replay: the chat bubble's convention (ThreadBubble.tsx).
const PLAY_LABEL: Record<SettledPlay, string> = {
  update: "Play update",
  replay: "Replay last",
  latest: "Play latest",
};

interface SettledGridProps {
  settled: SettledSessionView[];
  /** The play this card offers right now. */
  playFor: (session: SettledSessionView) => SettledPlay;
  /** A billable play for this session is in flight (double-tap guard). */
  isPending: (sessionId: string) => boolean;
  /** Shared coarse clock, so "settled N ago" ticks. */
  clock: number;
  onPlay: (session: SettledSessionView, play: SettledPlay) => void;
}

export function SettledGrid({ settled, playFor, isPending, clock, onPlay }: SettledGridProps) {
  if (settled.length === 0) {
    return <p className="px-1 py-8 text-center text-sm text-fg-muted">No settled threads</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      {settled.map((session) => {
        const play = playFor(session);
        return (
          <SettledCard
            key={session.sessionId}
            session={session}
            play={play}
            pending={isPending(session.sessionId)}
            clock={clock}
            onPlay={() => onPlay(session, play)}
          />
        );
      })}
    </div>
  );
}

function SettledCard({
  session,
  play,
  pending,
  clock,
  onPlay,
}: {
  session: SettledSessionView;
  play: SettledPlay;
  pending: boolean;
  clock: number;
  onPlay: () => void;
}) {
  const ago = timeAgo(session.cleanedAt, clock);
  return (
    <article
      className="rounded-2xl border border-line bg-surface p-4"
      data-session={session.sessionId}
    >
      <div className="flex items-start gap-3">
        <Avatar
          agent={session}
          className="grid size-14 shrink-0 place-items-center overflow-hidden rounded-xl bg-surface-strong text-sm font-semibold text-fg-muted opacity-75"
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-start gap-1.5">
            <ProjectChip project={session.project} className="mt-[2px]" />
            <div className="line-clamp-2 min-w-0 text-[15px] font-semibold" title={session.title}>
              {session.title || session.name}
            </div>
          </div>
          <div className="mt-1 truncate text-xs text-fg-muted">
            {session.character ? `${session.character} · ` : ""}
            {ago ? `settled ${ago}` : "settled"}
          </div>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-1">
        <button
          type="button"
          onClick={onPlay}
          disabled={pending}
          aria-busy={pending || undefined}
          className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-line-strong px-4 py-2 text-sm font-medium text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default disabled:border-line disabled:text-fg-faint disabled:hover:bg-transparent disabled:hover:text-fg-faint [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:fill-current"
        >
          {play === "replay" ? <IconPlay /> : <IconSparkle />} {PLAY_LABEL[play]}
        </button>
      </div>
    </article>
  );
}
