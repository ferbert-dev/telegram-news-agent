import "reflect-metadata";

import assert from "node:assert/strict";
import test from "node:test";

import { validateGroundedDraft } from "../../src/editorial/enrichment/grounded-draft.js";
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

type Call = { usageOperation: string; askLast?: string };

async function enrich(
  sources: string[],
  claimSources: string[],
  { firstText, secondText, thirdText, baselineText = HEADLINE, inputs = [], calls = [], similar = [], writers = [] }: {
    firstText?: string; secondText?: string | Error; thirdText?: string | Error; calls?: Call[];
    /** Per request: whether it is too close to the baseline, and who wrote it. */
    similar?: boolean[]; writers?: string[]; baselineText?: string; inputs?: unknown[];
  } = {},
) {
  const claims = claimSources.map((sourceUrl, index) => ({
    // The headline claim comes last, so cutting the tail blindly would lose it.
    text: index === claimSources.length - 1 ? HEADLINE : `Fact number ${index}`,
    sourceUrl,
    evidenceExcerpt: `Support ${index}`,
  }));
  const service = new EditorialEnrichmentService({
    validateDraft: validateGroundedDraft,
    measureSimilarity: () => ({
      metric: "m", score: 0, threshold: 1, tooSimilar: similar[calls.length - 1] ?? false,
    }),
  });
  return service.enrich({
    article: { title: HEADLINE, canonical_url: PRIMARY },
    primarySourceUrl: PRIMARY,
    baselineDraft: {
      headline: HEADLINE, telegramText: baselineText, claims: [], sourceUrls: [], caveat: "c",
    },
    evidence: sources.map((url) => ({ url, text: "t" })) as never,
    languageCode: "en",
    generator: {
      generateStructured: async ({ input, usageOperation, askLast }) => {
        calls.push({ usageOperation, askLast });
        const text = [firstText, secondText, thirdText][inputs.push(input) - 1] ?? articleText();
        if (text instanceof Error) throw text;
        return { provider: writers[calls.length - 1] ?? "openai", value: {
          readerAngle: "angle",
          draft: {
            headline: HEADLINE,
            telegramText: text,
            claims,
            sourceUrls: [...new Set(claimSources)],
            caveat: "c",
          },
        } };
      },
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

/** A headline of seven words and this many sentences of twelve. */
const sentences = (count: number) => `${HEADLINE}\n\n${Array(count).fill(SENTENCE).join(" ")}`;

test("when every attempt is too long, the closest one ships instead of the baseline", async () => {
  for (const [firstText, secondText, thirdText] of [
    [sentences(22), sentences(21), sentences(19)],
    [sentences(21), sentences(19), sentences(22)],
    [sentences(19), sentences(21), sentences(22)],
  ]) {
    const inputs: unknown[] = [];
    const outcome = await enrich([PRIMARY], [PRIMARY], { firstText, secondText, thirdText, inputs });
    assert.equal(outcome.status, "completed", JSON.stringify(outcome));
    if (outcome.status !== "completed") return;
    assert.equal(inputs.length, 3);
    assert.equal(outcome.attempts, 3);
    assert.equal(outcome.lengthDiagnostic, "too_long: 235 words, maximum 220");
    assert.equal(outcome.retryDiagnostic, thirdText === sentences(19) ? null : "too_long: 271 words, maximum 220");
    assert.ok(outcome.draft.telegramText.startsWith(sentences(19)));
    assert.deepEqual(outcome.draft.sourceUrls, [PRIMARY]);
  }
});

test("an article in range carries no length diagnostic", async () => {
  const outcome = await enrich([PRIMARY], [PRIMARY], { firstText: sentences(22) });
  assert.equal(outcome.status, "completed");
  if (outcome.status !== "completed") return;
  assert.equal(outcome.lengthDiagnostic, null);
  assert.equal(outcome.attempts, 2);
});

test("a short article ships only when it is longer than the baseline", async () => {
  const short = {
    firstText: sentences(3), secondText: sentences(10), thirdText: sentences(10),
  };
  const longer = await enrich([PRIMARY], [PRIMARY], { ...short, baselineText: sentences(7) });
  assert.equal(longer.status, "completed", JSON.stringify(longer));
  if (longer.status === "completed") {
    assert.equal(longer.lengthDiagnostic, "too_short: 127 words, minimum 185");
  }

  const shorter = await enrich([PRIMARY], [PRIMARY], { ...short, baselineText: sentences(11) });
  assert.equal(shorter.status, "failed");
  if (shorter.status === "failed") assert.match(shorter.diagnostic, /^too_short: 127/u);
});

test("a failed retry does not cost the article, and its reason is kept", async () => {
  const outcome = await enrich([PRIMARY], [PRIMARY], {
    firstText: sentences(19), secondText: new Error("quota"),
  });
  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  if (outcome.status !== "completed") return;
  assert.equal(outcome.lengthDiagnostic, "too_long: 235 words, maximum 220");
  assert.equal(outcome.retryDiagnostic, "provider_failed: quota");
});

test("an article over both ceilings is judged by the worse miss", async () => {
  /** Word count close to the limit, but far too many sentences. */
  const choppy = `${HEADLINE}\n\n${Array(31).fill("It rained there all day again now.").join(" ")}`;
  const closer = `${HEADLINE}\n\n${Array(23).fill("It rained there all day long again now.").join(" ")}`;
  const outcome = await enrich([PRIMARY], [PRIMARY], { firstText: choppy, secondText: closer, thirdText: choppy });
  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  if (outcome.status !== "completed") return;
  assert.equal(outcome.lengthDiagnostic, "too_many_sentences: 23, maximum 22");
  assert.equal(outcome.retryDiagnostic, "too_many_sentences: 31, maximum 22");
});

test("an article more than half a limit too long does not ship", async () => {
  const at = (count: number) => enrich([PRIMARY], [PRIMARY], {
    firstText: sentences(count), secondText: sentences(count), thirdText: sentences(count),
  });
  assert.equal((await at(26)).status, "completed"); // 319 words
  assert.equal((await at(27)).status, "failed"); // 331 words
});

test("a refusal names the bound that was missed most", async () => {
  const choppy = `${HEADLINE}\n\n${Array(34).fill("It rained there all day again.").join(" ")}`;
  const long = `${choppy.slice(0, -1)} and then it rained there all night too, friends.`; // 221 words
  const outcome = await enrich([PRIMARY], [PRIMARY], { firstText: long, secondText: long, thirdText: long });
  assert.equal(outcome.status, "failed");
  if (outcome.status === "failed") {
    assert.equal(outcome.diagnostic, "too_many_sentences: 34, maximum 22");
  }
});

test("after two misses another model is asked to edit the latest attempt", async () => {
  const calls: Call[] = [];
  const inputs: unknown[] = [];
  const outcome = await enrich([PRIMARY], [PRIMARY], {
    firstText: sentences(22), secondText: sentences(19), calls, inputs,
  });
  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  if (outcome.status !== "completed") return;
  assert.equal(outcome.lengthDiagnostic, null);
  assert.equal(outcome.attempts, 3);
  assert.deepEqual(calls, [
    { usageOperation: "editorial_enrichment", askLast: undefined },
    { usageOperation: "editorial_enrichment_retry", askLast: undefined },
    { usageOperation: "editorial_enrichment_refine", askLast: "openai" },
  ]);
  const { previousAttempt } = inputs[2] as { previousAttempt: { telegramText: string } };
  assert.ok(previousAttempt.telegramText.startsWith(sentences(19)));
});

test("a third request that fails leaves the closest attempt", async () => {
  const outcome = await enrich([PRIMARY], [PRIMARY], {
    firstText: sentences(22), secondText: sentences(19), thirdText: new Error("quota"),
  });
  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  if (outcome.status !== "completed") return;
  assert.equal(outcome.lengthDiagnostic, "too_long: 235 words, maximum 220");
  assert.equal(outcome.retryDiagnostic, "provider_failed: quota");
});

test("the third request avoids whoever wrote the latest attempt", async () => {
  const calls: Call[] = [];
  await enrich([PRIMARY], [PRIMARY], {
    firstText: sentences(22), secondText: sentences(19), writers: ["openai", "gemini"], calls,
  });
  assert.equal(calls[2]?.askLast, "gemini");
});

test("an article too close to the baseline is not asked for a third time", async () => {
  const twice: Call[] = [];
  const failed = await enrich([PRIMARY], [PRIMARY], { similar: [true, true], calls: twice });
  assert.equal(twice.length, 2);
  assert.equal(failed.status, "failed");

  const once: Call[] = [];
  const kept = await enrich([PRIMARY], [PRIMARY], {
    firstText: sentences(19), similar: [false, true], calls: once,
  });
  assert.equal(once.length, 2);
  assert.equal(kept.status, "completed", JSON.stringify(kept));
  if (kept.status === "completed") assert.match(kept.retryDiagnostic ?? "", /^too_similar/u);
});
