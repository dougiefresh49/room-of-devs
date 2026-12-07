/**
 * Project marker math, ported from T3 Code (pingdotgg/t3code
 * `packages/shared/src/projectMonogram.ts`) so a project reads the same in
 * the room as in T3's thread list: same two letters, same hue.
 */

/** The 18 hues, in T3's order. Each maps to a `--project-<hue>` token. */
export const PROJECT_HUES = [
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
] as const;

export type ProjectHue = (typeof PROJECT_HUES)[number];

/**
 * Two uppercase letters for a project folder name: the first letter, then the
 * first digit in the first word, else the first letter of the last word (2+
 * words), else the last letter of the single word (`x` → XX, as in T3).
 * `cursor-read-aloud` → CA, `fleet` → FT. No letters or digits at all → "PR".
 */
export function projectMonogram(name: string): string {
  const words =
    name
      .normalize("NFKC")
      .trim()
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const first = words[0];
  if (!first) return "PR";
  const chars = Array.from(first);
  const lead = chars[0] ?? first;
  const digit = chars.slice(1).find((ch) => /\p{N}/u.test(ch));
  const lastWord = words.length > 1 ? words[words.length - 1] : undefined;
  const second = digit ?? (lastWord ? Array.from(lastWord)[0] : chars[chars.length - 1]) ?? lead;
  return upperInitial(lead) + upperInitial(second);
}

/** One character per slot: some letters uppercase to two (ß → SS). */
function upperInitial(ch: string): string {
  return Array.from(ch.toUpperCase())[0] ?? ch;
}

/** Stable hue for a project name (T3's `projectMonogramColor` hash). */
export function projectHue(name: string): ProjectHue {
  const seed = name.normalize("NFKC").trim().toLowerCase() || "project";
  let index = 0;
  for (const ch of seed) index = (index * 31 + (ch.codePointAt(0) ?? 0)) % PROJECT_HUES.length;
  return PROJECT_HUES[index] ?? "gray";
}
