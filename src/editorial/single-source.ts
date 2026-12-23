/**
 * The source rule every published article obeys, whichever pass wrote it:
 * prose with no links in it, then exactly one source.
 */
const SOURCE_HEADINGS: Record<string, string> = {
  en: "Sources",
  uk: "Джерела",
  de: "Quellen",
};

const LABELS = "Sources?|Quellen?|Джерела|Джерело";
// An address ends at space, a quote, a dash that joins clauses or a bracket it
// did not open. The www lookbehinds allow a list dash, not a hyphenated word.
const URL_TOKEN =
  "(?:https?:\\/\\/|(?<![\\p{L}\\p{N}@./])(?<![\\p{L}\\p{N}]-)www\\.)" +
  "(?:[^\\s()<>\"«»“”—–…]|\\([^\\s()]*\\))+";

// A label counts as attribution only with its colon, or alone on its line with
// the link: "the open source https://… project" is a sentence.
const LABELLED_LINK = new RegExp(
  `[ \\t]*(?:(?<!\\p{L})(?:${LABELS})[ \\t]*:[ \\t]*(${URL_TOKEN})` +
    `|^[ \\t]*(?:${LABELS})[ \\t]+(${URL_TOKEN})(?=[ \\t]*$))`,
  "giu",
);
const BARE_LINK = new RegExp(`[ \\t]*(${URL_TOKEN})`, "giu");
const HEADING_LINE = new RegExp(`^\\s*(?:${LABELS})\\s*:?\\s*$`, "iu");

/** The punctuation a matched link ran into, which belongs to the sentence. */
function trailingPunctuation(url: string): string {
  return /[.,;:!?'\]]*$/u.exec(url)?.[0] ?? "";
}

const LIST_MARKER = /^\s*(?:[-*•]|\d+[.)])(?:\s+|$)/u;

function withoutLinks(line: string): string {
  const stripped = line
    .replace(LABELLED_LINK, (match, labelled?: string, alone?: string) =>
      // A lowercase "source:" is a word of the sentence: only its link goes.
      /^\s*\p{Ll}/u.test(match) ? match : trailingPunctuation(labelled ?? alone ?? ""))
    .replace(BARE_LINK, (_match, url: string) => trailingPunctuation(url));
  if (stripped === line) return line;
  const tidied = stripped.replace(/[ \t]*(?:\(\)|\[\]|<>)/gu, "");
  // A bullet or full stop with nothing left to belong to.
  return /[\p{L}\p{N}]/u.test(tidied.replace(LIST_MARKER, "")) ? tidied : "";
}

const HASHTAG_LINE = /^\s*(?:#[\p{L}\p{N}_]+\s*)+$/u;

/** A link alone, or hashtags: never reporting, wherever it sits in the block. */
function isLinkOnlyLine(line: string): boolean {
  return HASHTAG_LINE.test(line) || (line.trim() !== "" && withoutLinks(line) === "");
}

// An outlet's name: up to five capitalised words, so a sentence is not one.
const OUTLET = "\\p{Lu}[\\p{L}\\p{N}.&'’-]*(?:\\s+\\p{Lu}[\\p{L}\\p{N}.&'’-]*){0,4}";
const OUTLET_LABEL = new RegExp(`^${OUTLET}\\s*[:—–-]$`, "u");
const OUTLET_NAME = new RegExp(`^${OUTLET}$`, "u");

/** A link under a heading may also carry, or be only, the name of its outlet. */
function isCitationLine(line: string): boolean {
  if (isLinkOnlyLine(line)) return true;
  const rest = withoutLinks(line);
  const name = rest.replace(LIST_MARKER, "").trim();
  return rest === line
    ? !/[.!?]$/u.test(name) && OUTLET_NAME.test(name)
    : OUTLET_LABEL.test(name);
}

/**
 * The index after the source block that starts at `heading`. The block ends at
 * the first paragraph break, unless what follows is nothing but more links.
 */
function sourceBlockEnd(lines: readonly string[], heading: number): number {
  let end = heading + 1;
  let paragraphBroke = false;
  for (let index = end; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") {
      paragraphBroke = end > heading + 1;
      continue;
    }
    if (!(paragraphBroke ? isLinkOnlyLine(line) : isCitationLine(line))) break;
    end = index + 1;
  }
  return end;
}

/** The article's text without its source block, bare links or stranded labels. */
export function linklessProse(text: string): string {
  const lines = text.split(/\r?\n/u);
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (HEADING_LINE.test(line)) {
      const next = sourceBlockEnd(lines, index);
      // Only the block itself goes: reporting that follows it stays.
      if (next > index + 1 || lines.slice(next).every((rest) => rest.trim() === "")) {
        index = next - 1;
        kept.push("");
        continue;
      }
    }
    kept.push(withoutLinks(line));
  }
  return kept
    .map((line) => line.replace(/[ \t]{2,}/gu, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** Appends the one link under the localised heading legacy uses. */
export function withSourceBlock(prose: string, url: string, languageCode: string): string {
  const heading = SOURCE_HEADINGS[languageCode] ?? SOURCE_HEADINGS.en;
  return `${prose}\n\n${heading}:\n${url}`;
}
