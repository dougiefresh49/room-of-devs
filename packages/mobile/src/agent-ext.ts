/**
 * Phase-A optional agent/live fields — Lane 1 protocol may not be merged yet.
 * Read via safe optional access; never import from packages/protocol edits here.
 */
import type { AgentView } from "@room/protocol";

export type AgentViewExt = AgentView & { sdk?: boolean; replyable?: boolean };

export type AgentLiveExt = NonNullable<AgentView["live"]> & {
  muted?: boolean;
  lastEmitAt?: string | null;
};

/** Card type for the Active tab filter, derived on the client. */
export type AgentKind = "site" | "t3" | "team" | "claude";

export function agentKind(agent: AgentView): AgentKind {
  if (agent.site === true) return "site";
  if ((agent as AgentViewExt).sdk === true || agent.provider) return "t3";
  if (agent.isTeam) return "team";
  return "claude";
}

/** Site cards and other-provider T3 threads (#222) open the thread to read
 *  past messages, but never take replies. */
export function isChatEligible(agent: AgentView): boolean {
  const ext = agent as AgentViewExt;
  return agent.injectable || ext.sdk === true || agent.site === true || !!agent.provider;
}

/** Go live / the call view: Claude sessions only. Live mode tails a Claude
 *  transcript, and other-provider threads have none (their chat is read from
 *  T3's store). */
export function isLiveEligible(agent: AgentView): boolean {
  return isChatEligible(agent) && !agent.provider;
}

/** Phase B optional field — may be absent until protocol lane merges. */
export function readReplyable(agent: AgentView): boolean | undefined {
  const ext = agent as AgentViewExt;
  return ext.replyable;
}

/** Composer + call "Send a text" gate — deploy-skew fallback to injectable. */
export function isReplyComposerEligible(agent: AgentView): boolean {
  if (agent.site === true || agent.provider) return false;
  return readReplyable(agent) ?? agent.injectable;
}

export function readLiveMuted(agent: AgentView): boolean {
  const live = agent.live as AgentLiveExt | null;
  return live?.muted === true;
}

/** Fingerprint for live text-freshness thread bumps (convo-state onSnapshot). */
export function liveFreshFingerprint(agent: AgentView): string {
  const live = agent.live as AgentLiveExt | null;
  return [
    live?.lastEmitAt ?? "",
    live?.lastActivity?.at ?? "",
    String(live?.toolCount ?? 0),
    agent.state,
  ].join("\0");
}

/**
 * Newest activity first: the hook's last prompt/stop touch (`lastActivityAt`),
 * falling back to `raisedAt`. Cards with neither sink to the end; ties keep
 * the daemon's order (stable sort).
 */
export function byRecentActivity(a: AgentView, b: AgentView): number {
  const at = (x: AgentView) => Date.parse(x.lastActivityAt ?? x.raisedAt ?? "") || 0;
  return at(b) - at(a);
}
