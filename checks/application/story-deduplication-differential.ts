import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

import * as legacy from "../../src/story-deduplication.js";
import { EvidenceCurationService } from "../../src/research/curation/evidence-curation.engine.js";
import {
  SemanticStoryDecision,
  SEMANTIC_STORY_DECISION_JSON_SCHEMA,
} from "../../src/research/curation/story-deduplication-schema.js";
import { FallbackStructuredGenerationAdapter } from "../../src/research/research-ai-adapter.js";

const candidate = {
  title: "Parliament approves national rail budget after long debate",
  summary: "<p>Lawmakers approved 40 billion for rail &amp; stations.</p>",
  publishedAt: "2026-12-20T12:00:00Z",
  publisher: "Example Times",
};

const publishedStories = [
  ["article-1", "Parliament approves rail budget", "Lawmakers approved 40 billion for rail."],
  ["article-2", "National rail budget debate continues", "Parliament is still debating the rail budget."],
  ["article-3", "Volcano erupts near island village", "Residents were evacuated overnight."],
].map(([article_id, title, feed_summary], index) => ({
  article_id: article_id!,
  title: title!,
  feed_summary: feed_summary!,
  message_text: `${title}. ${feed_summary}`,
  published_at: `2026-12-1${index + 1}T12:00:00.000Z`,
  story_fingerprint: null,
}));

/** Compares one candidate through both versions and returns what each asked for and decided. */
async function compareWithBoth(answer: () => unknown) {
  const requests: Array<Record<string, unknown>> = [];
  const provider = {
    async generateStructured(request: Record<string, unknown>) {
      requests.push(request);
      return { value: answer(), provider: "test", model: "test-model", usageEvents: [] };
    },
  };
  const service = new EvidenceCurationService(
    async () => [],
    { fetchPinned: async () => new Response() },
    { async sleep() {} },
    new FallbackStructuredGenerationAdapter(provider as never),
  );
  const oldDecision = await legacy.evaluateStoryDuplicate({ candidate, publishedStories, aiProvider: provider });
  const newDecision = await service.evaluateStoryDuplicate(candidate as never, publishedStories as never);
  assert.equal(requests.length, 2);
  return { oldDecision, newDecision, oldRequest: requests[0]!, newRequest: requests[1]! };
}

test("the typed story decision schemas equal the legacy ones", () => {
  assert.deepEqual(SEMANTIC_STORY_DECISION_JSON_SCHEMA, legacy.SEMANTIC_STORY_DECISION_JSON_SCHEMA);
  assert.deepEqual(z.toJSONSchema(SemanticStoryDecision), z.toJSONSchema(legacy.SemanticStoryDecision));
});

test("the typed answer schema accepts and refuses exactly what the legacy one does", () => {
  const valid = { relation: "same_story", matchedPublishedArticleId: "article-1", confidence: 0.9, reason: "Same vote" };
  const answers: Array<[unknown, boolean]> = [
    [valid, true],
    [{ ...valid, relation: "meaningful_update" }, true],
    [{ ...valid, relation: "distinct", matchedPublishedArticleId: null }, true],
    [{ ...valid, confidence: 0 }, true],
    [{ ...valid, confidence: 1 }, true],
    [{ ...valid, reason: "r".repeat(280) }, true],
    [{ ...valid, extra: true }, true],
    [{ ...valid, relation: "duplicate" }, false],
    [{ ...valid, matchedPublishedArticleId: 1 }, false],
    [{ ...valid, matchedPublishedArticleId: undefined }, false],
    [{ ...valid, confidence: -0.01 }, false],
    [{ ...valid, confidence: 1.01 }, false],
    [{ ...valid, confidence: "0.9" }, false],
    [{ ...valid, reason: "" }, false],
    [{ ...valid, reason: "r".repeat(281) }, false],
    [{}, false],
    [null, false],
  ];
  for (const [answer, accepted] of answers) {
    const typed = SemanticStoryDecision.safeParse(answer);
    const old = legacy.SemanticStoryDecision.safeParse(answer);
    assert.equal(typed.success, accepted, JSON.stringify(answer));
    assert.equal(old.success, accepted, JSON.stringify(answer));
    assert.deepEqual(typed.data, old.data);
    assert.deepEqual(typed.error?.issues, old.error?.issues);
  }
});

test("both versions send the provider the same request and reach the same decision", async () => {
  for (const [relation, matchedPublishedArticleId, expected] of [
    ["same_story", "article-1", "duplicate"],
    ["meaningful_update", "article-2", "follow_up"],
    ["distinct", null, "distinct"],
  ] as const) {
    const { oldDecision, newDecision, oldRequest, newRequest } = await compareWithBoth(() => ({
      relation, matchedPublishedArticleId, confidence: 0.91, reason: "Compared with the published story",
    }));
    const { zodSchema: oldZod, ...oldRest } = oldRequest;
    const { zodSchema: newZod, ...newRest } = newRequest;
    assert.deepEqual(newRest, oldRest);
    assert.equal(oldZod, legacy.SemanticStoryDecision);
    assert.equal(newZod, SemanticStoryDecision);
    assert.equal(newDecision.relation, expected);
    assert.equal(newDecision.decisionSource, "ai");
    assert.deepEqual(newDecision, oldDecision);
  }
});

test("both versions hold back a candidate when the comparison fails or names an unknown story", async () => {
  const failed = await compareWithBoth(() => { throw new Error("provider down"); });
  assert.equal(failed.newDecision.relation, "uncertain");
  assert.deepEqual(failed.newDecision, failed.oldDecision);

  // The two word this reason differently, so only the outcome is compared.
  const unknown = await compareWithBoth(() => ({
    relation: "same_story", matchedPublishedArticleId: "article-99", confidence: 0.9, reason: "Same vote",
  }));
  const { reason: _newReason, ...newOutcome } = unknown.newDecision;
  const { reason: _oldReason, ...oldOutcome } = unknown.oldDecision;
  assert.equal(newOutcome.relation, "uncertain");
  assert.deepEqual(newOutcome, oldOutcome);
});
