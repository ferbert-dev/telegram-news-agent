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
const URL_TOKEN = "(?:https?:\\/\\/|(?<![\\p{L}\\p{N}@./-])www\\.)\\S+";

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
  let end = url.length;
  while (end > 0) {
    const last = url.charAt(end - 1);
    if (last === ")") {
      const link = url.slice(0, end);
      // Balanced parentheses are part of the address.
      if (link.split("(").length >= link.split(")").length) break;
    } else if (!".,;:!?…»”\"'\]>".includes(last)) {
      break;
    }
    end -= 1;
  }
  return url.slice(end);
}

function withoutLinks(line: string): string {
  const stripped = line
    .replace(LABELLED_LINK, (_match, labelled?: string, alone?: string) =>
      trailingPunctuation(labelled ?? alone ?? ""))
    .replace(BARE_LINK, (_match, url: string) => trailingPunctuation(url));
  if (stripped === line) return line;
  const tidied = stripped.replace(/[ \t]*(?:\(\)|\[\]|<>)/gu, "");
  // A bullet or full stop with nothing left to belong to.
  return /[\p{L}\p{N}]/u.test(tidied) ? tidied : "";
}

/** What may sit under a source heading: links, their short labels, hashtags. */
function isCitationLine(line: string): boolean {
  if (/^\s*(?:#[\p{L}\p{N}_]+\s*)*$/u.test(line)) return true;
  const rest = withoutLinks(line);
  return rest !== line && (rest === "" || /^[^.!?]{0,60}[:—–-]\s*$/u.test(rest));
}

/** The article's text without its source block, bare links or stranded labels. */
export function linklessProse(text: string): string {
  const lines = text.split(/\r?\n/u);
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (HEADING_LINE.test(line)) {
      let next = index + 1;
      while (next < lines.length && isCitationLine(lines[next] ?? "")) next += 1;
      // Only the block itself goes: reporting that follows it stays.
      if (next > index + 1 || next === lines.length) {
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
