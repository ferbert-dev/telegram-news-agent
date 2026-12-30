import type { EditorialEvidence } from "../editorial-application.contracts.js";

/**
 * How long the enriched article may be, in words and sentences.
 *
 * A parameter rather than a constant because the answer is editorial, not
 * technical. The legacy module hard-codes 90-140 words and six sentences in
 * one place and repeats them inside a prompt in another, so changing the
 * length of an article meant editing a frozen file in two places and hoping
 * they agreed.
 */
export type EnrichmentLimits = {
  minWords: number;
  maxWords: number;
  maxSentences: number;
  /**
   * How many source links the published article carries.
   *
   * One, by the repository owner's decision, and the reasoning is worth
   * recording because it is not obvious: the corroborating publishers are
   * themselves newsrooms that took the story from somewhere else, so a list of
   * four links is not four independent authorities -- it is an invitation to
   * go and read the article elsewhere. What they are worth is their DETAIL.
   *
   * So they stay in the evidence the model writes from and are attributed by
   * name in the prose, and the reader gets one link: the article this run
   * actually went to. The per-claim attribution is unchanged and still
   * recorded in reviewer_notes, so the audit trail keeps every source even
   * though the published text shows one.
   */
  maxPublishedSources: number;
};

export const DEFAULT_ENRICHMENT_LIMITS: EnrichmentLimits = {
  // 185 to 220 is the owner's range: a target with a corrective retry.
  //
  // Refusing an article over a bound would make posts SHORTER, not longer: the
  // baseline that ships instead runs to about a hundred words. So a draft out of
  // range is told its own word count and asked again, then another model is
  // asked, and when that misses too, the closest one ships if it is not far out.
  minWords: 185,
  maxWords: 220,
  // High enough for short sentences: 200 words in 16 sentences is about 12
  // words each. At 14, with one or two sentences per paragraph, published
  // posts averaged 22 to 25 words a sentence and were hard to read.
  maxSentences: 22,
  maxPublishedSources: 1,
};

/** One claim in the article, and the supplied source that supports it. */
export type EnrichmentEvidenceMapEntry = {
  claim: string;
  sourceUrl: string;
  /**
   * The model's own account of what in the source supports the claim.
   *
   * Free text, deliberately. The legacy module required this to appear as an
   * exact substring of the source, and enforced it with `String.includes`
   * after normalising only unicode form and whitespace -- so a straight quote
   * where the source had a typographic one, or an en dash for an em dash,
   * threw and discarded the entire enrichment. It also, by construction,
   * required the model to copy rather than write.
   *
   * That requirement is gone at the repository owner's explicit direction: the
   * point of retrieving details is that the model writes an article from them,
   * not that it reproduces them. The control that remains is the one that
   * actually prevents invention -- `validateGroundedDraft` refuses any claim
   * whose source URL was not supplied as evidence for this article.
   */
  evidenceExcerpt: string;
};

export type EnrichedArticle = {
  headline: string;
  telegramText: string;
  claims: Array<{ text: string; sourceUrl: string }>;
  sourceUrls: string[];
  caveat: string;
};

export type EditorialEnrichmentOutcome =
  | {
      status: "completed";
      draft: EnrichedArticle;
      readerAngle: string;
      evidenceMap: EnrichmentEvidenceMapEntry[];
      similarity: { metric: string; score: number; threshold: number };
      provider: string | null;
      model: string | null;
      attempts: number;
      /**
       * Null when the article is within the limits. Otherwise the bound it
       * misses: no attempt landed in range, and a finished article up to half
       * a bound out of range is better for the reader than the baseline.
       */
      lengthDiagnostic: string | null;
      /** Why the last attempt did not ship, when an earlier one did although out of range. */
      retryDiagnostic: string | null;
    }
  | {
      /**
       * The baseline stands. Carries the reason, because "it fell back" is the
       * observation that hides the finding -- four consecutive runs on the
       * integration stage reported exactly that and nothing more.
       */
      status: "failed";
      diagnostic: string;
      attempts: number;
    };

export type EnrichmentGenerationPort = {
  generateStructured(input: {
    systemInstruction: string;
    input: unknown;
    zodSchema: unknown;
    jsonSchema: unknown;
    schemaName: string;
    usageOperation: string;
    /** The provider to try only after all others. */
    askLast?: string;
  }): Promise<{
    value?: unknown;
    provider?: string | null;
    model?: string | null;
    usageEvents?: unknown[];
  }>;
};

export type EditorialEnrichmentRequest = {
  article: { title?: string | null; canonical_url?: string | null };
  /** The one link the article publishes: the source this run went to. */
  primarySourceUrl: string;
  baselineDraft: EnrichedArticle;
  evidence: readonly EditorialEvidence[];
  languageCode: string;
  generator: EnrichmentGenerationPort;
};

/**
 * The two functions this pass is given, as injected ports:
 * `grounded-draft.ts` and `editorial-similarity.ts`, wired together in
 * `editorial-enrichment.ports.ts`.
 *
 * `validateGroundedDraft` is the control that refuses a claim whose source URL
 * was never supplied. The baseline draft goes through the same function.
 */
export type GroundedDraftValidator = (
  draft: unknown,
  evidence: readonly unknown[],
  options: {
    languageCode: string;
    minWords: number;
    maxWords: number;
    maxSentences: number;
  },
) => EnrichedArticle;

export type SimilarityMeasure = (
  baseline: unknown,
  candidate: unknown,
) => { metric: string; score: number; threshold: number; tooSimilar: boolean };

export type EditorialEnrichmentPorts = {
  validateDraft: GroundedDraftValidator;
  measureSimilarity: SimilarityMeasure;
};
