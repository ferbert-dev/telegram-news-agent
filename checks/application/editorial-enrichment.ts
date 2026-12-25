import "reflect-metadata";

import assert from "node:assert/strict";
import test from "node:test";

import { validateGroundedDraft } from "../../src/draft.js";
import { EditorialEnrichmentService } from "../../src/editorial/enrichment/editorial-enrichment.service.js";
import type { EditorialEnrichmentPorts } from "../../src/editorial/enrichment/editorial-enrichment.contracts.js";

const PRIMARY = "https://example.com/primary";
const HEADLINE = "A river town gets a new bridge";
const SENTENCE = "The town will open the new bridge to all cars on Monday.";

/** Sixteen sentences of twelve words: the shape the prompt asks for. */
function articleText(): string {
  const paragraph = Array(4).fill(SENTENCE).join(" ");
  return [HEADLINE, ...Array(4).fill(paragraph)].join("\n\n");
}

async function enrich(
  sources: string[],
  claimSources: string[],
  { firstText, inputs = [] }: { firstText?: string; inputs?: unknown[] } = {},
) {
  const claims = claimSources.map((sourceUrl, index) => ({
    // The headline claim comes last, so cutting the tail blindly would lose it.
    text: index === claimSources.length - 1 ? HEADLINE : `Fact number ${index}`,
    sourceUrl,
    evidenceExcerpt: `Support ${index}`,
  }));
  const service = new EditorialEnrichmentService({
    validateDraft: validateGroundedDraft as unknown as EditorialEnrichmentPorts["validateDraft"],
    measureSimilarity: () => ({ metric: "m", score: 0, threshold: 1, tooSimilar: false }),
  });
  return service.enrich({
    article: { title: HEADLINE, canonical_url: PRIMARY },
    primarySourceUrl: PRIMARY,
    baselineDraft: {
      headline: HEADLINE, telegramText: HEADLINE, claims: [], sourceUrls: [], caveat: "c",
    },
    evidence: sources.map((url) => ({ url, text: "t" })) as never,
    languageCode: "en",
    generator: {
      generateStructured: async ({ input }) => ({
        value: {
          readerAngle: "angle",
          draft: {
            headline: HEADLINE,
            telegramText: inputs.push(input) === 1 && firstText ? firstText : articleText(),
            claims,
            sourceUrls: [...new Set(claimSources)],
            caveat: "c",
          },
        },
      }),
    },
  });
}

test("an article with more claims and sources than a draft holds is kept", async () => {
  const sources = [PRIMARY, ...Array.from({ length: 9 }, (_, i) => `https://example.com/${i}`)];
  const claimSources = Array.from({ length: 17 }, (_, i) => sources[(i + 1) % sources.length]!);
  const outcome = await enrich(sources, claimSources);

  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  if (outcome.status !== "completed") return;
  assert.equal(outcome.draft.claims.length, 12);
  assert.equal(outcome.draft.claims[0]?.text, HEADLINE);
  assert.equal(new Set(outcome.draft.claims.map((c) => c.sourceUrl)).size, 6);
  assert.equal(outcome.evidenceMap.length, 17);
  assert.deepEqual(outcome.evidenceMap[16], {
    claim: HEADLINE,
    sourceUrl: claimSources[16],
    evidenceExcerpt: "Support 16",
  });
  assert.deepEqual(outcome.draft.sourceUrls, [PRIMARY]);
});

test("a claim beyond the draft's bounds is still checked against the sources", async () => {
  const claimSources: string[] = Array(17).fill(PRIMARY);
  claimSources[15] = "https://invented.example/";
  const outcome = await enrich([PRIMARY], claimSources);

  assert.equal(outcome.status, "failed");
  if (outcome.status === "failed") assert.match(outcome.diagnostic, /^not_grounded:/u);
});

test("a retry over length sees the source of every claim", async () => {
  const sources = [PRIMARY, ...Array.from({ length: 9 }, (_, i) => `https://example.com/${i}`)];
  const claimSources = Array.from({ length: 17 }, (_, i) => sources[(i + 1) % sources.length]!);
  const inputs: unknown[] = [];
  const outcome = await enrich(sources, claimSources, {
    firstText: `${HEADLINE}\n\n${SENTENCE}`,
    inputs,
  });

  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  assert.equal(outcome.attempts, 2);
  const { previousAttempt } = inputs[1] as { previousAttempt: { claims: unknown[] } };
  assert.equal(previousAttempt.claims.length, 17);
});
