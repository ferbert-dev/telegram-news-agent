import type { SimilarityMeasure } from "./editorial-enrichment.contracts.js";

/** At or above this score a rewrite counts as a copy of the baseline. */
export const EDITORIAL_SIMILARITY_THRESHOLD = 0.68;
const EDITORIAL_SIMILARITY_METRIC = "lexical_bigram_containment_v1";

type DraftText = { headline?: unknown; telegramText?: unknown } | null | undefined;

/** Lower-case words of the headline and the text, without links. */
function editorialTokens(draft: DraftText): string[] {
  return `${draft?.headline ?? ""} ${draft?.telegramText ?? ""}`
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/https?:\/\/\S+/giu, " ")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Neighbouring word pairs; a single word stands for itself. */
function tokenBigrams(tokens: string[]): string[] {
  if (tokens.length < 2) return tokens;
  return tokens
    .slice(0, -1)
    .map((token, index) => `${token}\u0000${tokens[index + 1]}`);
}

/** How many items both lists share, counting repeats. */
function multisetOverlap(left: string[], right: string[]): number {
  const rightCounts = new Map<string, number>();
  for (const item of right) {
    rightCounts.set(item, (rightCounts.get(item) ?? 0) + 1);
  }
  let overlap = 0;
  for (const item of left) {
    const count = rightCounts.get(item) ?? 0;
    if (count > 0) {
      overlap += 1;
      rightCounts.set(item, count - 1);
    }
  }
  return overlap;
}

/**
 * How close a rewritten article is to its baseline, from 0 to 1: three parts
 * shared word pairs, one part shared vocabulary.
 *
 * The typed twin of the function in the frozen `src/editorial-enrichment.js`.
 * `checks/application/editorial-similarity-differential.ts` compares the two.
 */
export const measureEditorialSimilarity: SimilarityMeasure = (baseline, candidate) => {
  const baselineTokens = editorialTokens(baseline as DraftText);
  const candidateTokens = editorialTokens(candidate as DraftText);
  const baselineBigrams = tokenBigrams(baselineTokens);
  const candidateBigrams = tokenBigrams(candidateTokens);
  const bigramTotal = baselineBigrams.length + candidateBigrams.length;
  const bigramDice = bigramTotal
    ? (2 * multisetOverlap(baselineBigrams, candidateBigrams)) / bigramTotal
    : 0;
  const baselineSet = new Set(baselineTokens);
  const candidateSet = new Set(candidateTokens);
  const smallerSetSize = Math.min(baselineSet.size, candidateSet.size);
  const tokenContainment = smallerSetSize
    ? [...baselineSet].filter((token) => candidateSet.has(token)).length / smallerSetSize
    : 0;
  const score = Number((bigramDice * 0.75 + tokenContainment * 0.25).toFixed(4));
  return {
    metric: EDITORIAL_SIMILARITY_METRIC,
    score,
    threshold: EDITORIAL_SIMILARITY_THRESHOLD,
    tooSimilar: score >= EDITORIAL_SIMILARITY_THRESHOLD,
  };
};
