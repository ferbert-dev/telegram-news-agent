import { LANGUAGE_OPTIONS } from "../../settings/domain/news-settings.js";
import { validateMessage } from "../../telegram/transport/telegram-bot-api.client.js";
import { draftRuleError } from "../draft-refusal.js";
import { TelegramDraft } from "../telegram-draft.schema.js";
import { countSentences } from "./sentence-count.js";

/** The word above the list of links, by language. */
export const SOURCE_HEADINGS: Record<string, string> = {
  en: "Sources",
  uk: "Джерела",
  de: "Quellen",
};

/** What a post may have, when the caller sets no limits of its own. */
export const MAX_DRAFT_SENTENCES = 5;
export const MAX_DRAFT_WORDS = 120;

export type GroundedDraftOptions = {
  languageCode?: string;
  minWords?: number;
  maxSentences?: number;
  maxWords?: number;
};

/** Words and sentences of the article, without its list of sources. */
function proseMetrics(text: string): { words: number; sentences: number } {
  const prose = (text.split(/\n\s*(?:Sources?|Quellen?|Джерела):\s*\n/iu, 1)[0] ?? "").trim();
  if (!prose) return { words: 0, sentences: 0 };
  return {
    words: prose.split(/\s+/).length,
    sentences: Math.max(1, countSentences(prose)),
  };
}

function withHeadlineFirst(telegramText: string, headline: string): string {
  const normalizedHeadline = headline.trim();
  if (!normalizedHeadline) {
    throw draftRuleError("headline_missing", "Draft headline is required");
  }
  const normalizedText = telegramText.trim();
  const firstLine = normalizedText.split(/\r?\n/u, 1)[0] ?? "";
  if (firstLine.trim() === normalizedHeadline) {
    return `${normalizedHeadline}${normalizedText.slice(firstLine.length)}`;
  }
  return `${normalizedHeadline}\n\n${normalizedText}`;
}

/**
 * Refuses a draft that cites a source it was not given, whose headline is not
 * one of its own sourced claims, or that is too short or too long.
 *
 * Returns the normalised draft: the headline on the first line, and every cited
 * link listed under the text when the text does not already contain it.
 *
 * Used for the baseline draft and for the enriched one. The typed twin of the
 * function in the frozen `src/draft.js`; `checks/application/grounded-draft-differential.ts`
 * compares the two, so that this rule cannot drift between them.
 */
export function validateGroundedDraft(
  draft: unknown,
  evidence: readonly unknown[],
  {
    languageCode = "en",
    minWords = 0,
    maxSentences = MAX_DRAFT_SENTENCES,
    maxWords = MAX_DRAFT_WORDS,
  }: GroundedDraftOptions = {},
): TelegramDraft {
  if (!LANGUAGE_OPTIONS[languageCode]) {
    throw new Error("languageCode must be en, uk, or de");
  }
  const parsed = TelegramDraft.parse(draft);
  const allowedUrls = new Set(evidence.map((item) => (item as { url?: unknown }).url));

  for (const claim of parsed.claims) {
    if (!allowedUrls.has(claim.sourceUrl)) {
      throw draftRuleError(
        "claim_source_unsupported",
        `Draft cites unsupported source: ${claim.sourceUrl}`,
      );
    }
  }
  for (const sourceUrl of parsed.sourceUrls) {
    if (!allowedUrls.has(sourceUrl)) {
      throw draftRuleError(
        "listed_source_unsupported",
        `Draft lists unsupported source: ${sourceUrl}`,
      );
    }
  }

  const headline = parsed.headline.normalize("NFKC").trim();
  if (!parsed.claims.some((claim) => claim.text.normalize("NFKC").trim() === headline)) {
    throw draftRuleError(
      "headline_not_a_claim",
      "Draft headline must be an exact source-linked claim",
    );
  }

  const sourceUrls = [
    ...new Set([...parsed.sourceUrls, ...parsed.claims.map((claim) => claim.sourceUrl)]),
  ];
  const missingUrls = sourceUrls.filter((url) => !parsed.telegramText.includes(url));
  const titledText = withHeadlineFirst(parsed.telegramText, parsed.headline);
  const normalized = TelegramDraft.parse({
    ...parsed,
    telegramText: missingUrls.length
      ? `${titledText}\n\n${SOURCE_HEADINGS[languageCode]}:\n${missingUrls.join("\n")}`
      : titledText,
    // Checked again: claims can add links beyond the limit of the list.
    sourceUrls,
  });

  const metrics = proseMetrics(normalized.telegramText);
  if (metrics.words < minWords) {
    throw draftRuleError(
      "too_few_words",
      `Draft is below the ${minWords}-word editorial minimum`,
      metrics.words,
    );
  }
  if (metrics.sentences > maxSentences) {
    throw draftRuleError(
      "too_many_sentences",
      `Draft exceeds the ${maxSentences}-sentence limit`,
      metrics.sentences,
    );
  }
  if (metrics.words > maxWords) {
    throw draftRuleError(
      "too_many_words",
      `Draft exceeds the ${maxWords}-word safety limit`,
      metrics.words,
    );
  }
  validateMessage(normalized.telegramText);
  return normalized;
}
