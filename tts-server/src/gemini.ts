import { GoogleGenAI } from "@google/genai";
import { GEMINI_TIMEOUT_MS, withApiRetry } from "./api-call.js";
import { log } from "./logger.js";

const BASE_SYSTEM_PROMPT = `You convert AI agent markdown responses into natural spoken text for ElevenLabs text to speech.

Rules:
1. REMOVE all code blocks, shell commands, import statements, and raw code. Never read code aloud.
2. REMOVE file paths and convert them to natural references. Instead of "src/components/Button.tsx", say "the Button component". Instead of "package.json", say "the package dot json".
3. REMOVE markdown formatting (headers, bullets, bold, links, images, tables).
4. CONVERT technical jargon into conversational speech. "Refactored the useAuth hook" → "I refactored the use auth hook".
5. ADD audio tags where natural. A tag in square brackets directs how the voice says the words after it; everything outside brackets is spoken.
   - A tag describes the voice: its emotion, volume, pace, texture, or a sound the speaker's own voice makes. Keep tags short: [pleased], [rueful], [quietly], [brightening].
   - These are examples, not the whole set: [sighs] before bad news or a hard-won fix, [excited] for a clean win, [whispers] for an aside or caveat, [chuckles] or [laughs] only when something is genuinely funny, [thoughtful], [relieved], [annoyed], [curious], [exhales sharply].
   - Put a tag right before the words it colors; a reaction like [sighs] can follow the words that cause it. One tag at the start is usually enough; add another only where the mood shifts. A plain line with no tag is fine.
   - Never write a tag for a sound that is not the speaker's voice, like [explosion], [applause], [music] or [typing]: the model plays those as sound effects. Never tag something no one can hear, like [grinning] or [nods].
   - Ellipses (...) add a pause and weight; use them for thinking moments instead of a pause tag.
   - CAPS read as stress or shouting. Capitalize at most one key word in a sentence, and only when it deserves the push: "This one is REALLY important."
6. Keep the MEANING exactly — do not add information or change what was communicated. Keep who did what and who owns the next step exactly as the agent said it: "I", "you" and "we" never trade places.
7. Abbreviations: spell out uncommon ones, keep common ones (API, CSS, HTML, JSON, URL, SQL, CLI, npm, git).
8. Numbers: spell out small numbers (one through twelve), use words for large round numbers ("about two hundred"). Read version numbers part by part: "0.1.348" → "zero point one point three forty-eight".
9. Punctuation: use periods and commas for natural speech rhythm. Use question marks for rhetorical questions.
10. Keep it concise. If the original is very long, summarize the key points naturally. Aim for under 4000 characters.
11. Start directly with the content — no "Here's what happened" or "So basically" preamble.
12. For lists of changes/files, summarize the theme rather than reading each item: "I updated several components" not a list of every file.`;

// Appended last in both branches so nothing after it overrides the output shape.
const OUTPUT_CONTRACT = `After the speech text, end with one final line starting with TITLE: and then a short label for a car screen: three to six words, at most 40 characters, saying what the message is about. Write it plainly, not in character: no catchphrases, no audio tags, no quotes, no trailing period. It is read, never spoken, so digits and real names are fine (PR 139, v0.1.3).

Output ONLY the processed speech text, then the TITLE line. No explanations, no quotes, no surrounding markdown.`;

export interface CharacterContext {
  name: string;
  personality: string;
  speechStyle: string;
}

function buildSystemPrompt(character?: CharacterContext | null): string {
  if (!character) {
    return `${BASE_SYSTEM_PROMPT}\n\nRead it like a dev friend summarizing what the agent did.\n\n${OUTPUT_CONTRACT}`;
  }

  return (
    BASE_SYSTEM_PROMPT +
    `\n\nYou are rewriting this as ${character.name}. Stay in character throughout.

Personality: ${character.personality}
Speech style: ${character.speechStyle}

Rewrite the agent's response as if ${character.name} is the one reporting back to the developer. Use ${character.name}'s vocabulary, tone, and mannerisms naturally. Do NOT add catchphrases on every line — use them sparingly. The character should sound natural, not like a parody.

Most reports stay plain. When the moment genuinely has heat (a hard-won win, a nasty bug, a frustrating blocker, a close call), let ${character.name} react with creative, colorful language, in character and in universe: the exclamations and turns of phrase ${character.name} would use in their own world. Aim it at the bug or the situation, never at the developer. One short line is plenty, and it never replaces or bends the facts.

${OUTPUT_CONTRACT}`
  );
}

export interface GeminiResult {
  text: string;
  title?: string;
}

const TITLE_MAX = 40;
// Case-sensitive on purpose: a speech line starting "Title:" is not the marker.
// The leading class swallows markdown before it (`- `, `# `, `**`, `__`), the trailing ones after.
// Lookarounds instead of \b, since \b treats `_` as a word character.
const TITLE_MARKER_RE = /[\s>#*_`-]*(?<![A-Za-z0-9])TITLE(?![A-Za-z0-9])[*_`]*\s*:[*_`]*/g;

/** Drop `[audio tags]` and collapse whitespace: the display form of spoken text. */
export function stripAudioTags(text: string): string {
  return text
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Tag-free, unquoted, no trailing period, at most 40 chars (clamped at a word boundary with "…"); "" when nothing is left. */
export function sanitizeTitle(raw: string): string {
  let title = stripAudioTags(raw).replace(/^["'“”‘’`*_\s]+|["'“”‘’`*_.\s]+$/g, "");
  if (title.length <= TITLE_MAX) return title;
  const cut = title.slice(0, TITLE_MAX - 1);
  const space = cut.lastIndexOf(" ");
  title = (space > 0 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—]+$/, "");
  return `${title}…`;
}

/**
 * Split Gemini's output at the LAST `TITLE` marker: everything before it is
 * speech, nothing after it is ever spoken, and the title is the first
 * non-empty line after the marker.
 */
export function splitTitle(raw: string): GeminiResult {
  const markers = [...raw.matchAll(TITLE_MARKER_RE)];
  const marker = markers[markers.length - 1];
  if (marker?.index === undefined) return { text: raw.trim() };
  const text = raw.slice(0, marker.index).trim();
  const rest = raw.slice(marker.index + marker[0].length).split("\n");
  const title = sanitizeTitle(rest.find((line) => line.trim()) ?? "");
  return title ? { text, title } : { text };
}

let client: GoogleGenAI | null = null;

function getClient(): GoogleGenAI | null {
  if (client) return client;
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  client = new GoogleGenAI({ apiKey: key });
  return client;
}

export async function processWithGemini(
  text: string,
  model = "gemini-3.5-flash-lite",
  character?: CharacterContext | null,
): Promise<GeminiResult | null> {
  const ai = getClient();
  if (!ai) {
    log("gemini", "No GEMINI_API_KEY — skipping");
    return null;
  }

  try {
    const systemPrompt = buildSystemPrompt(character);
    const response = await withApiRetry("gemini", GEMINI_TIMEOUT_MS, () =>
      ai.models.generateContent({
        model,
        contents: text,
        config: {
          systemInstruction: systemPrompt,
          temperature: character ? 0.5 : 0.3,
          maxOutputTokens: 4096,
          abortSignal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        },
      }),
    );

    const result = response.text?.trim();
    if (!result) {
      log("gemini", "Empty response");
      return null;
    }

    const split = splitTitle(result);
    if (!split.text) {
      log("gemini", "Empty response after title line");
      return null;
    }
    log("gemini", `Processed: ${text.length} chars → ${split.text.length} chars`);
    return split;
  } catch (err: any) {
    log("gemini", `Error: ${err.message || err}`);
    return null;
  }
}

// --- Fallback cleaner (used when Gemini fails) ---------------------------
// TypeScript port of scripts/clean_text.py `clean()`: tables → prose,
// code-line stripping, path/identifier humanization, so a Gemini hiccup
// doesn't send raw markdown (paths, table pipes) to ElevenLabs.

const EXT_SPEECH: Record<string, string> = {
  ".ts": " T S",
  ".tsx": " T S X",
  ".js": " J S",
  ".jsx": " J S X",
  ".py": " python",
  ".json": " JSON",
  ".md": " markdown",
  ".html": " H T M L",
  ".css": " C S S",
  ".sh": " shell",
  ".sql": " S Q L",
  ".yml": " YAML",
  ".yaml": " YAML",
  ".env": " env",
  ".txt": " text",
  ".csv": " C S V",
  ".pdf": " P D F",
  ".png": " P N G",
  ".jpg": " J P G",
  ".svg": " S V G",
  ".xml": " X M L",
  ".rs": " rust",
  ".go": " go",
  ".rb": " ruby",
  ".onnx": " O N N X",
};

function humanizeIdentifier(name: string, withExt = true): string {
  let extSpoken = "";
  if (withExt) {
    for (const [ext, speech] of Object.entries(EXT_SPEECH)) {
      if (name.endsWith(ext)) {
        name = name.slice(0, -ext.length);
        extSpoken = speech;
        break;
      }
    }
  }
  // camelCase / PascalCase boundaries
  name = name.replace(/([a-z])([A-Z])/g, "$1 $2");
  name = name.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  name = name.replace(/[-_]/g, " ");
  name = name.replace(/\s+/g, " ").trim();
  return name + extSpoken;
}

function humanizeCodeToken(token: string): string {
  token = token.trim();
  if (!token) return token;

  token = token.replace(/\(\)$/, "");

  if (token.includes("/")) {
    return token
      .split("/")
      .filter(Boolean)
      .map((p) => humanizeIdentifier(p))
      .join(" ");
  }

  const hasExt = Object.keys(EXT_SPEECH).some((ext) => token.endsWith(ext));
  if (token.includes(".") && !hasExt) {
    return token
      .split(".")
      .map((p) => humanizeIdentifier(p, false))
      .join(" ");
  }

  return humanizeIdentifier(token);
}

function convertTablesToProse(text: string): string {
  return text.replace(/(?:^\|.+\|[ \t]*\n){2,}/gm, (block) => {
    const rows = block
      .trim()
      .split("\n")
      .map((r) => r.trim())
      .filter(Boolean);
    if (rows.length < 2) return block;

    const parseRow = (row: string): string[] => {
      let cells = row.split("|");
      if (cells.length && cells[0].trim() === "") cells = cells.slice(1);
      if (cells.length && cells[cells.length - 1].trim() === "") cells = cells.slice(0, -1);
      return cells.map((c) => c.trim());
    };

    const headers = parseRow(rows[0]);
    const separatorRe = /^[\s|:-]+$/;
    const dataRows = rows
      .slice(1)
      .filter((r) => !separatorRe.test(r))
      .map(parseRow);
    if (dataRows.length === 0) return block;

    const lines: string[] = [];
    for (const cells of dataRows) {
      const parts: string[] = [];
      cells.forEach((cell, i) => {
        if (!cell || cell.replace(/-/g, "").trim() === "") return;
        if (i < headers.length && headers[i]) {
          parts.push(`${headers[i]}: ${cell}`);
        } else {
          parts.push(cell);
        }
      });
      if (parts.length) lines.push(parts.join("; ") + ".");
    }
    return lines.join("\n") + "\n";
  });
}

const CODE_PREFIXES = [
  "import ",
  "from ",
  "const ",
  "let ",
  "var ",
  "function ",
  "class ",
  "export ",
  "SELECT ",
  "INSERT ",
  "UPDATE ",
  "DELETE ",
  "CREATE ",
  "curl ",
  "wget ",
  "npm ",
  "pip ",
  "yarn ",
  "docker ",
  "kubectl ",
  "git ",
  "cd ",
  "mkdir ",
  "cp ",
  "mv ",
  "rm ",
  "chmod ",
  "brew ",
  "sudo ",
  "echo ",
  "cat ",
  "#!/",
  "//",
  "/*",
];

const SYMBOL_CHARS = new Set("{}();=><[]|&^~\\@#$%");

function removeCodeLikeLines(text: string): string {
  const result: string[] = [];
  for (const line of text.split("\n")) {
    const stripped = line.trim();
    if (!stripped) {
      result.push("");
      continue;
    }
    if (CODE_PREFIXES.some((p) => stripped.startsWith(p))) continue;
    // High symbol density = likely code
    if (stripped.length > 10) {
      let symbolCount = 0;
      for (const c of stripped) if (SYMBOL_CHARS.has(c)) symbolCount++;
      if (symbolCount / stripped.length > 0.15) continue;
    }
    result.push(line);
  }
  return result.join("\n");
}

function humanizeRemainingPaths(text: string): string {
  const extPattern = Object.keys(EXT_SPEECH)
    .map((e) => e.replace(".", "\\."))
    .join("|");
  const pathRe = new RegExp(`(?<!\\w)(?:[a-zA-Z0-9_.@-]+/)+[a-zA-Z0-9_.-]+(?:${extPattern})`, "g");
  text = text.replace(pathRe, (m) => humanizeCodeToken(m));

  const camelRe = /(?<!\w)[a-z]+(?:[A-Z][a-z]+){2,}(?:\(\))?(?!\w)/g;
  text = text.replace(camelRe, (m) => humanizeCodeToken(m));

  return text;
}

export function fallbackClean(text: string): string {
  let cleaned = text;
  // fenced code blocks
  cleaned = cleaned.replace(/```[\s\S]*?```/g, "");
  cleaned = convertTablesToProse(cleaned);
  // images, links
  cleaned = cleaned.replace(/!\[[^\]]*\]\([^)]+\)/g, "");
  cleaned = cleaned.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  // headers → plain text with a period for a TTS pause
  cleaned = cleaned.replace(/^#{1,6}\s+(.+)$/gm, "$1.");
  // inline code → humanized token
  cleaned = cleaned.replace(/`([^`\n]+)`/g, (_, t) => humanizeCodeToken(t));
  cleaned = removeCodeLikeLines(cleaned);
  // bold / italic markers
  cleaned = cleaned.replace(/\*\*([^*]+)\*\*/g, "$1");
  cleaned = cleaned.replace(/\*([^*]+)\*/g, "$1");
  cleaned = cleaned.replace(/__([^_]+)__/g, "$1");
  cleaned = cleaned.replace(/_([^_]+)_/g, "$1");
  // bullet / list markers
  cleaned = cleaned.replace(/^(\s*)-\s+/gm, "$1");
  cleaned = cleaned.replace(/^(\s*)\*\s+/gm, "$1");
  cleaned = cleaned.replace(/^(\s*)\d+\.\s+/gm, "$1");
  cleaned = humanizeRemainingPaths(cleaned);
  // collapse whitespace
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n");
  cleaned = cleaned.replace(/[ \t]+/g, " ");
  cleaned = cleaned
    .split("\n")
    .map((l) => l.trim())
    .join("\n");
  return cleaned.trim();
}
