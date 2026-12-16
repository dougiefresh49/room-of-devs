/**
 * Transcript service — bounded parsing of Claude Code session transcripts
 * (<sessionId>.jsonl under ~/.claude/projects) with separate projections.
 *
 * Lives outside mobile-http on purpose: the HTTP layer was the wrong owner
 * for parsing, and the current UI projection deliberately drops tool_result
 * blocks — a limitation of THAT projection, not of the service. The future
 * conversational layer (docs/design-conversational-layer.md) will add a
 * redacted tool-output projection here for factual Q&A ("what was that URL")
 * without touching the entry parser.
 */
import { openSync, readSync, closeSync, fstatSync } from "fs";
import { findTranscript } from "../live-tail.js";
import { t3TurnItems } from "../t3-thread-state.js";

/** Parse no more than this many bytes from the tail of a transcript — very
 *  long sessions (100MB+ observed) must not stall a snapshot-adjacent path. */
const MAX_PARSE_BYTES = 8 * 1024 * 1024;

/** Per-message cap. Long agent reports (tables, owner items) run past 2,000
 *  chars and were cut off mid-word in the chat view (#212); 20,000 keeps a
 *  40-item /thread response under ~1MB even in the worst case. */
const MAX_TEXT_CHARS = 20_000;
/** User entries stay at the reply limit (4,000). Harness-injected bodies
 *  (skills, command expansions) are dropped or collapsed below (#214). */
const MAX_USER_CHARS = 4_000;
/** Thinking rows (#213) stay at the speak_text limit, and tailMessages caps
 *  how many ride along, so /thread stays near the ~1MB bound above. */
const MAX_THINKING_CHARS = 4_000;

export interface TranscriptEntry {
  /** "thinking" = an assistant thinking block (#213); "event" = a one-line
   *  harness marker such as a loaded skill or a slash command (#214). */
  role: "user" | "agent" | "thinking" | "event";
  /** Text blocks only in this projection; truncated to MAX_TEXT_CHARS (user: MAX_USER_CHARS) each. */
  text: string;
  at: string | null;
}

/**
 * Harness-injected `type:user` text (#214): Claude Code writes skill bodies,
 * command expansions and reminders into the transcript as user entries. Returns
 * the one-line event to show instead, "" to drop the entry, or null when the
 * text is something the owner (or a T3 agent relaying for them) really sent.
 */
function injectedUserEvent(entry: any, text: string): string | null {
  const skill = /^Base directory for this skill: (\S+)/.exec(text);
  if (skill) return `Loaded skill ${skill[1].replace(/\/+$/, "").split("/").pop()}`;
  if (/^<command-(name|message)>/.test(text)) {
    const name = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/.exec(text)?.[1];
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1].trim() ?? "";
    if (name) return `/${name}${args ? ` ${args}` : ""}`.slice(0, MAX_USER_CHARS);
  }
  if (
    text === "[Request interrupted by user]" ||
    text === "[Request interrupted by user for tool use]"
  ) {
    return "Interrupted";
  }
  if (entry?.isCompactSummary) return "Context compacted";
  if (entry?.isMeta) return "";
  if (
    /^<(task-notification|local-command-stdout|local-command-caveat|system-reminder|command-message)\b/.test(
      text,
    )
  ) {
    return "";
  }
  return null;
}

export interface ThreadItem extends TranscriptEntry {
  /** Agent items: true when this was the last agent message of its turn. */
  final?: boolean;
}

/** Raw JSONL lines → typed entries. Sidechains and tool results excluded;
 *  harness-injected user text becomes an event or is dropped. */
function parseEntries(raw: string): TranscriptEntry[] {
  const items: TranscriptEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // tail cut may truncate the first line — skip partials
    }
    if (entry?.isSidechain) continue;
    const content = entry?.message?.content;
    const blocks = Array.isArray(content) ? content : [];
    const at = typeof entry?.timestamp === "string" ? entry.timestamp : null;
    if (entry?.type === "user") {
      if (entry.toolUseResult !== undefined || blocks.some((b: any) => b?.type === "tool_result")) {
        continue;
      }
      const text = (
        typeof content === "string"
          ? content
          : blocks
              .filter((b: any) => b?.type === "text" && typeof b.text === "string")
              .map((b: any) => b.text)
              .join("\n")
      ).trim();
      if (!text) continue;
      const event = injectedUserEvent(entry, text);
      if (event === "") continue;
      if (event !== null) {
        items.push({ role: "event", text: event, at });
        continue;
      }
      items.push({ role: "user", text: text.slice(0, MAX_USER_CHARS), at });
    } else if (entry?.type === "assistant") {
      for (const block of blocks) {
        if (
          block?.type === "thinking" &&
          typeof block.thinking === "string" &&
          block.thinking.trim()
        ) {
          items.push({
            role: "thinking",
            text: block.thinking.trim().slice(0, MAX_THINKING_CHARS),
            at,
          });
          continue;
        }
        if (block?.type !== "text" || typeof block.text !== "string" || !block.text.trim()) {
          continue;
        }
        items.push({ role: "agent", text: block.text.trim().slice(0, MAX_TEXT_CHARS), at });
      }
    }
  }
  return items;
}

/** Read (the bounded tail of) a session transcript; null = no transcript.
 *  Reads AT MOST MAX_PARSE_BYTES from disk — a 100MB transcript must not be
 *  loaded whole just to slice its tail. */
function readTranscriptRaw(sessionId: string): string | null {
  const transcript = findTranscript(sessionId);
  if (!transcript) return null;
  let fd: number | null = null;
  try {
    fd = openSync(transcript, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, MAX_PARSE_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const text = buf.toString("utf-8");
    if (size <= MAX_PARSE_BYTES) return text;
    // Tail cut on a line boundary; parseEntries skips a torn first line.
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : text;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

/** A user message, a slash command, or an interrupt closes the agent's turn;
 *  thinking rows and other events (a skill loading mid-turn) do not. */
function endsTurn(item: TranscriptEntry): boolean {
  if (item.role === "user") return true;
  return item.role === "event" && (item.text.startsWith("/") || item.text === "Interrupted");
}

/** The last `limit` user/agent messages plus the thinking and event rows
 *  between them, so thinking rows don't crowd out history (#213). Only the
 *  newest 2 × limit thinking rows are kept, which bounds the response size
 *  without ever cutting a message. */
export function tailMessages<T extends TranscriptEntry>(items: T[], limit: number): T[] {
  if (limit <= 0) return [];
  let start = 0;
  let seen = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].role !== "user" && items[i].role !== "agent") continue;
    if (++seen === limit) {
      start = i;
      break;
    }
  }
  let thinkingLeft = limit * 2;
  const kept: T[] = [];
  for (let i = items.length - 1; i >= start; i--) {
    if (items[i].role === "thinking" && thinkingLeft-- <= 0) continue;
    kept.push(items[i]);
  }
  return kept.reverse();
}

/** Mark the last agent message before each owner turn (and the trailing one) final. */
function markFinals(items: ThreadItem[]): ThreadItem[] {
  let lastAgent: ThreadItem | null = null;
  for (const item of items) {
    if (item.role === "agent") {
      item.final = false;
      lastAgent = item;
    } else if (endsTurn(item) && lastAgent) {
      lastAgent.final = true;
      lastAgent = null;
    }
  }
  if (lastAgent) lastAgent.final = true;
  return items;
}

/**
 * UI thread projection (mobile chat view): user + agent text messages plus
 * thinking rows and harness events, with `final` marking the last agent
 * message before each user turn (and the trailing one).
 */
export function transcriptThread(sessionId: string): ThreadItem[] | null {
  const raw = readTranscriptRaw(sessionId);
  if (raw === null) return null;
  return markFinals(parseEntries(raw).map((e) => ({ ...e })));
}

/** Owner turns a T3 thread opens with (#224: "at least 5 or 6 turns"). */
const T3_THREAD_TURNS = 6;
/** Row bound for those turns; thinking rows are the bulk on a long turn. */
const T3_THREAD_ROWS = 400;
/** One line for a notice T3 or the provider wrote into the user role. */
const T3_EVENT_CHARS = 160;

/** A notice T3 or the provider wrote into the user role, as one event line. */
function t3NoticeEvent(text: string): string {
  let line = text.split("\n", 1)[0].trim();
  // "Delegated task <node id> (<title>) in child thread <id> [completed]:"
  const task = /^Delegated task \S+ \((.+)\) in child thread \S+ \[(\w+)\]/.exec(line);
  if (task) line = `Delegated task ${task[2]}: ${task[1]}`;
  // Events read as labels ("Interrupted"), not sentences.
  return line.replace(/[.:]\s*$/, "").slice(0, T3_EVENT_CHARS);
}

/**
 * The same projection for a T3 thread on another provider (codex,
 * antigravity, cursor), read from T3's own turn items: no Claude transcript
 * exists for these. Covers the last T3_THREAD_TURNS owner turns, so callers
 * don't trim it again with tailMessages. Owner messages (and a delegate brief
 * sent over MCP) are user rows; reasoning is a thinking row; notices T3 or
 * the provider wrote into the user role and provider errors are events.
 */
export function t3Thread(threadId: string): ThreadItem[] | null {
  const rows = t3TurnItems(threadId, T3_THREAD_TURNS, MAX_TEXT_CHARS, T3_THREAD_ROWS);
  if (!rows) return null;
  const items: ThreadItem[] = [];
  for (const r of rows) {
    const text = r.text.trim();
    if (r.type === "assistant_message") items.push({ role: "agent", text, at: r.at });
    else if (r.type === "reasoning") {
      items.push({ role: "thinking", text: text.slice(0, MAX_THINKING_CHARS), at: r.at });
    } else if (r.type === "error") {
      items.push({ role: "event", text: `Error: ${t3NoticeEvent(text)}`, at: r.at });
    } else if (r.createdBy === "agent" && r.source !== "mcp") {
      items.push({ role: "event", text: t3NoticeEvent(text), at: r.at });
    } else {
      items.push({ role: "user", text: text.slice(0, MAX_USER_CHARS), at: r.at });
    }
  }
  return markFinals(items);
}
