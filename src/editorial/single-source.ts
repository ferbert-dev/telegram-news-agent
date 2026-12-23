/**
 * The source rule every published article obeys, whichever pass wrote it:
 * prose with no links in it, then exactly one source.
 */
const SOURCE_HEADINGS: Record<string, string> = {
  en: "Sources",
  uk: "Джерела",
  de: "Quellen",
};

const HEADINGS = "Sources?|Quellen?|Джерела|Джерело";

/** The article's text without its source block, bare links or stranded labels. */
export function linklessProse(text: string): string {
  return (
    text
      .replace(new RegExp(`\\n\\s*(?:${HEADINGS}):?\\s*\\n[\\s\\S]*$`, "iu"), "")
      // A label immediately before a URL goes with its link rather than being
      // left behind as a colon on its own.
      .replace(
        new RegExp(`(?:^|[\\s(])(?:Source|Quelle|${HEADINGS})\\s*:?\\s*https?:\\/\\/\\S+`, "giu"),
        "",
      )
      .replace(/https?:\/\/\S+/gu, "")
      .split(/\r?\n/u)
      .map((line) => line.replace(/[ \t]{2,}/gu, " ").trimEnd())
      .join("\n")
      .replace(/\n{3,}/gu, "\n\n")
      .trim()
  );
}

/** Appends the one link under the localised heading legacy uses. */
export function withSourceBlock(prose: string, url: string, languageCode: string): string {
  const heading = SOURCE_HEADINGS[languageCode] ?? SOURCE_HEADINGS.en;
  return `${prose}\n\n${heading}:\n${url}`;
}
