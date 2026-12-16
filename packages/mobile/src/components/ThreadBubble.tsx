/**
 * One chat message (spec §B1), laid out like T3 Code (#212): the user's text
 * is a right-aligned card; the agent's text has no card and spans the full
 * thread width. Both roles render sanitized markdown (SummaryText → @room/ui
 * Markdown, mobile "inert" link policy). Thinking blocks are a collapsed
 * "Thinking" row that expands to the text plus a play chip (#213); harness
 * events (a loaded skill, a slash command) are one muted line (#214). Agent
 * FINAL bubbles carry a play affordance (owner 2026-08-15), and so do the
 * intermediate messages inside a collapsed turn (#217): "replay" replays the saved clip for free (play icon);
 * "update" grants the queued unheard update; "generate" re-synthesizes an
 * older final with no clip. The sparkle icon marks the billable pair
 * (update/generate both synthesize) vs the free replay. The parent resolves
 * which action applies and handles the dispatch.
 */
import { useEffect, useState, type ReactNode } from "react";
import { IconPlay, IconSparkle, SummaryText } from "@room/ui";
import type { ReplayEntry, ThreadItem } from "../api.js";
import { IconChevron } from "../icons.js";

export type BubblePlayAction =
  | { kind: "replay"; entry: ReplayEntry }
  | { kind: "update" }
  | { kind: "generate"; text: string };

interface ThreadBubbleProps {
  item: ThreadItem;
  play: BubblePlayAction | null;
  onPlayReplay: (entry: ReplayEntry) => void;
  onGrant: () => void;
  onSpeakText: (text: string) => void;
}

const CHIP_CLASS =
  "mt-2 inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface py-1 pl-2 pr-2.5 text-[12px] font-semibold text-fg transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent [&_svg]:size-3.5 [&_svg]:fill-current";

export function ThreadBubble({
  item,
  play,
  onPlayReplay,
  onGrant,
  onSpeakText,
}: ThreadBubbleProps) {
  if (item.role === "user") {
    return (
      <div className="max-w-[92%] self-end break-words rounded-2xl rounded-br-md border border-line bg-surface-strong px-3.5 py-2.5 text-[14px] leading-relaxed text-fg">
        <SummaryText text={item.text} linkPolicy="inert" className="cv-md" />
      </div>
    );
  }

  if (item.role === "event") {
    return (
      <div className="w-full min-w-0 truncate px-1 text-[12px] font-medium text-fg-faint">
        {item.text}
      </div>
    );
  }

  const chip = (
    <PlayChip play={play} onPlayReplay={onPlayReplay} onGrant={onGrant} onSpeakText={onSpeakText} />
  );

  if (item.role === "thinking") {
    return <ThinkingRow text={item.text} chip={chip} />;
  }

  const dim = !item.final;
  return (
    <div className={`w-full min-w-0 self-stretch break-words px-1 py-1 ${dim ? "opacity-70" : ""}`}>
      <SummaryText
        text={item.text}
        linkPolicy="inert"
        className={`cv-md text-[14px] leading-relaxed ${dim ? "text-fg-muted" : "text-fg"}`}
      />
      {chip}
    </div>
  );
}

/** The collapsed-row toggle shared by thinking rows and turn groups. */
function CollapseToggle({
  open,
  onToggle,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className="inline-flex items-center gap-1 rounded-md py-0.5 text-[12px] font-semibold text-fg-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent [&_svg]:size-3.5"
    >
      <span className={`transition-transform ${open ? "" : "-rotate-90"}`}>
        <IconChevron />
      </span>
      {children}
    </button>
  );
}

/** Collapsed by default like T3 Code; expanding shows the text and its play chip. */
function ThinkingRow({ text, chip }: { text: string; chip: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="w-full min-w-0 self-stretch px-1">
      <CollapseToggle open={open} onToggle={() => setOpen((v) => !v)}>
        Thinking
      </CollapseToggle>
      {open ? (
        <div className="mt-1 break-words border-l-2 border-line pl-3">
          <SummaryText
            text={text}
            linkPolicy="inert"
            className="cv-md text-[13px] leading-relaxed text-fg-muted"
          />
          {chip}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A finished turn's steps behind one "Worked for 11m 40s" row, like T3 Code
 * (#217). Collapsed by default; expanding shows the steps in order.
 */
export function TurnGroup({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex w-full min-w-0 flex-col gap-3 self-stretch">
      <div className="border-b border-line px-1 pb-1.5">
        <CollapseToggle open={open} onToggle={() => setOpen((v) => !v)}>
          {label}
        </CollapseToggle>
      </div>
      {open ? children : null}
    </div>
  );
}

function PlayChip({
  play,
  onPlayReplay,
  onGrant,
  onSpeakText,
}: Pick<ThreadBubbleProps, "play" | "onPlayReplay" | "onGrant" | "onSpeakText">) {
  return play?.kind === "replay" ? (
    <button type="button" onClick={() => onPlayReplay(play.entry)} className={CHIP_CLASS}>
      <IconPlay /> Play
    </button>
  ) : play?.kind === "update" ? (
    <button type="button" onClick={onGrant} className={CHIP_CLASS}>
      <IconSparkle /> Play update
    </button>
  ) : play?.kind === "generate" ? (
    <GenerateChip text={play.text} onSpeakText={onSpeakText} />
  ) : null;
}

/** How long a billable Play stays disabled after a tap: synthesis takes a few
 *  seconds, and the chip turns into a free replay once the clip lands. */
const GENERATE_COOLDOWN_MS = 30_000;

/** Last billable tap per text. Module-level so collapsing a thinking row or
 *  reopening the sheet doesn't reset the cooldown. */
const lastGenerateAt = new Map<string, number>();

/** Billable synthesis: one tap per cooldown, so a double tap bills once. */
function GenerateChip({
  text,
  onSpeakText,
}: {
  text: string;
  onSpeakText: (text: string) => void;
}) {
  const remaining = () => (lastGenerateAt.get(text) ?? 0) + GENERATE_COOLDOWN_MS - Date.now();
  const [sent, setSent] = useState(() => remaining() > 0);
  useEffect(() => {
    if (!sent) return;
    const id = setTimeout(() => setSent(false), Math.max(0, remaining()));
    return () => clearTimeout(id);
  }, [sent, text]);
  return (
    <button
      type="button"
      disabled={sent}
      onClick={() => {
        if (sent || remaining() > 0) return;
        lastGenerateAt.set(text, Date.now());
        setSent(true);
        onSpeakText(text);
      }}
      className={`${CHIP_CLASS} disabled:opacity-60`}
    >
      <IconSparkle /> {sent ? "Playing…" : "Play"}
    </button>
  );
}
