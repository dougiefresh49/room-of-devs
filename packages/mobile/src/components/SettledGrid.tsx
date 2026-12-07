/**
 * The Settled tab (#134): T3 threads whose card was cleaned on settle, from
 * the snapshot's `settled` list (the daemon's t3_settled.json record, 3-day
 * TTL, newest first). Read-only cards: avatar, thread title, project chip,
 * "settled N ago", and Replay last, which App resolves to a saved clip, so it
 * bills nothing. No chat, reply, live or grant: the session is gone.
 */
import type { SettledSessionView } from "@room/protocol";
import { ProjectChip } from "@room/ui";
import { timeAgo } from "../time.js";
import { Avatar } from "./Avatar.js";

interface SettledGridProps {
  settled: SettledSessionView[];
  /** Whether replay/ still holds a clip for this session (it keeps the newest 20). */
  hasClip: (sessionId: string) => boolean;
  /** Shared coarse clock, so "settled N ago" ticks. */
  clock: number;
  onReplayLast: (session: SettledSessionView) => void;
}

export function SettledGrid({ settled, hasClip, clock, onReplayLast }: SettledGridProps) {
  if (settled.length === 0) {
    return <p className="px-1 py-8 text-center text-sm text-fg-muted">No settled threads</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      {settled.map((session) => (
        <SettledCard
          key={session.sessionId}
          session={session}
          hasClip={hasClip(session.sessionId)}
          clock={clock}
          onReplayLast={() => onReplayLast(session)}
        />
      ))}
    </div>
  );
}

function SettledCard({
  session,
  hasClip,
  clock,
  onReplayLast,
}: {
  session: SettledSessionView;
  hasClip: boolean;
  clock: number;
  onReplayLast: () => void;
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
          onClick={onReplayLast}
          disabled={!hasClip}
          className="rounded-xl border border-line-strong px-4 py-2 text-sm font-medium text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default disabled:border-line disabled:text-fg-faint disabled:hover:bg-transparent disabled:hover:text-fg-faint"
        >
          {hasClip ? "Replay last" : "No saved clip"}
        </button>
      </div>
    </article>
  );
}
