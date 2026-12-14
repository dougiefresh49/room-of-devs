/**
 * The room: one AgentCard per visible (non-hidden) agent. Pure presentational
 * fan-out — App owns the store reads and passes derived props/callbacks.
 * The card-type filter (#204) narrows the list; a stored filter that matches
 * nothing in the room falls back to All without overwriting the pref.
 */
import type { AgentView, NowPlaying } from "@room/protocol";
import type { OutputDevice, RoomFilter } from "../prefs.js";
import { agentKind, type AgentKind } from "../agent-ext.js";
import { AgentCard } from "./AgentCard.js";
import { KindFilter } from "./KindFilter.js";

interface RoomGridProps {
  agents: AgentView[];
  nowPlaying: NowPlaying | null;
  clock: number;
  output: OutputDevice;
  filter: RoomFilter;
  onFilter: (value: RoomFilter) => void;
  isGrantPending: (sessionId: string) => boolean;
  onGrant: (sessionId: string) => void;
  onReplayLast: (agent: AgentView) => void;
  onChat: (agent: AgentView) => void;
  onHide: (rawName: string) => void;
  onDismiss: (sessionId: string) => void;
  /** Shown when `agents` is empty. */
  emptyText?: string;
}

export function RoomGrid({
  agents,
  nowPlaying,
  clock,
  output,
  filter,
  onFilter,
  isGrantPending,
  onGrant,
  onReplayLast,
  onChat,
  onHide,
  onDismiss,
  emptyText = "No agents in the room",
}: RoomGridProps) {
  if (agents.length === 0) {
    return <p className="px-1 py-8 text-center text-sm text-fg-muted">{emptyText}</p>;
  }
  const counts = new Map<AgentKind, number>();
  for (const agent of agents) {
    const kind = agentKind(agent);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  // Fall back to All when the chosen kind is absent or it's the only kind.
  const active: RoomFilter =
    filter !== "all" && counts.size > 1 && (counts.get(filter) ?? 0) > 0 ? filter : "all";
  const shown = active === "all" ? agents : agents.filter((a) => agentKind(a) === active);
  return (
    <>
      <KindFilter counts={counts} total={agents.length} value={active} onChange={onFilter} />
      <div className="flex flex-col gap-3">
        {shown.map((agent) => (
          <AgentCard
            key={agent.sessionId}
            agent={agent}
            nowPlaying={nowPlaying}
            clock={clock}
            output={output}
            grantPending={isGrantPending(agent.sessionId)}
            onGrant={() => onGrant(agent.sessionId)}
            onReplayLast={() => onReplayLast(agent)}
            onChat={() => onChat(agent)}
            onHide={() => onHide(agent.name)}
            onDismiss={() => onDismiss(agent.sessionId)}
          />
        ))}
      </div>
    </>
  );
}
