import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

import * as legacy from "../../src/news-curation.js";
import {
  CURATION_CANDIDATE_LIMIT,
  CURATION_SUMMARY_CHAR_LIMIT,
  EvidenceCurationService,
  InvalidNewsCandidateCurationError,
} from "../../src/research/curation/evidence-curation.engine.js";
import {
  NewsCandidateCuration,
  NEWS_CANDIDATE_CURATION_JSON_SCHEMA,
} from "../../src/research/curation/news-curation-schema.js";
import { FallbackStructuredGenerationAdapter } from "../../src/research/research-ai-adapter.js";

const candidates = Array.from({ length: 45 }, (_value, index) => ({
  title: `Story ${index}`,
  canonicalUrl: `https://publisher-${index % 30}.example/${index}`,
  publishedAt: index % 4 ? "2026-12-01T12:00:00Z" : null,
  summary: index % 3 ? `<p>Summary   ${index}</p> ${"long ".repeat(200)}` : null,
  publisher: index % 5 ? `Publisher-${index % 30}` : null,
  score: 90 - index,
  source: { name: `Source ${index % 30}`, topic_codes: ["world"], reliability_score: index % 7 ? 80 : null },
}));

/** Runs one ranking through both versions and returns what each asked for and gave back. */
async function rankWithBoth(
  value: unknown,
  settings: { languageCode?: string; topicCodes?: string[]; customTopics?: string[] },
  traceId?: string,
) {
  const requests: Array<Record<string, unknown>> = [];
  const provider = {
    async generateStructured(request: Record<string, unknown>) {
      requests.push(request);
      return { value, provider: "test", model: "test-model", usageEvents: [{ provider: "test", raw: "must not escape" }] };
    },
  };
  const service = new EvidenceCurationService(
    async () => [],
    { fetchPinned: async () => new Response() },
    { async sleep() {} },
    new FallbackStructuredGenerationAdapter(provider as never),
  );
  const outcome = (run: Promise<unknown>) => run.then((result) => ({ result, error: null }), (error) => ({ result: null, error }));
  const oldOutcome = await outcome(legacy.curateNewsCandidates({ aiProvider: provider, candidates, newsSettings: settings, traceId }));
  const newOutcome = await outcome(service.curateNewsCandidates(candidates, settings, undefined, undefined, traceId));
  assert.equal(requests.length, 2);
  return { oldOutcome, newOutcome, oldRequest: requests[0]!, newRequest: requests[1]! };
}

test("the typed curation schemas and limits equal the legacy ones", () => {
  assert.deepEqual(NEWS_CANDIDATE_CURATION_JSON_SCHEMA, legacy.NEWS_CANDIDATE_CURATION_JSON_SCHEMA);
  assert.deepEqual(z.toJSONSchema(NewsCandidateCuration), z.toJSONSchema(legacy.NewsCandidateCuration));
  assert.equal(CURATION_CANDIDATE_LIMIT, legacy.CURATION_CANDIDATE_LIMIT);
  assert.equal(CURATION_SUMMARY_CHAR_LIMIT, legacy.CURATION_SUMMARY_CHAR_LIMIT);
});

test("the typed answer schema accepts and refuses exactly what the legacy one does", () => {
  const ids = (length: number) => Array.from({ length }, (_value, index) => `candidate-${index + 1}`);
  const answers: Array<[unknown, boolean]> = [
    [{ rankedCandidateIds: ids(1) }, true],
    [{ rankedCandidateIds: ids(12) }, true],
    [{ rankedCandidateIds: ids(2), extra: true }, true],
    [{ rankedCandidateIds: ids(13) }, false],
    [{ rankedCandidateIds: [] }, false],
    [{ rankedCandidateIds: [""] }, false],
    [{ rankedCandidateIds: [1] }, false],
    [{ rankedCandidateIds: "candidate-1" }, false],
    [{}, false],
    [null, false],
  ];
  for (const [answer, accepted] of answers) {
    const typed = NewsCandidateCuration.safeParse(answer);
    const old = legacy.NewsCandidateCuration.safeParse(answer);
    assert.equal(typed.success, accepted, JSON.stringify(answer));
    assert.equal(old.success, accepted, JSON.stringify(answer));
    assert.deepEqual(typed.data, old.data);
    assert.deepEqual(typed.error?.issues, old.error?.issues);
  }
});

test("both versions send the provider the same request and rank the same way", async () => {
  for (const [settings, traceId] of [
    [{ languageCode: "de", topicCodes: ["world", "unknown"], customTopics: ["Robotics"] }, "trace-1"],
    [{}, undefined],
  ] as const) {
    const { oldOutcome, newOutcome, oldRequest, newRequest } = await rankWithBoth(
      { rankedCandidateIds: ["candidate-3", "candidate-1"] },
      { ...settings } as never,
      traceId,
    );
    const { zodSchema: oldZod, ...oldRest } = oldRequest;
    const { zodSchema: newZod, ...newRest } = newRequest;
    assert.deepEqual(newRest, oldRest);
    assert.equal(oldZod, legacy.NewsCandidateCuration);
    assert.equal(newZod, NewsCandidateCuration);
    assert.equal(oldOutcome.error, null);
    assert.deepEqual(newOutcome, oldOutcome);
  }
});

test("both versions refuse unknown and repeated candidate IDs with the same error", async () => {
  for (const rankedCandidateIds of [["candidate-99"], ["candidate-1", "candidate-1"]]) {
    const { oldOutcome, newOutcome } = await rankWithBoth({ rankedCandidateIds }, {});
    assert.ok(oldOutcome.error instanceof legacy.InvalidNewsCandidateCurationError);
    assert.ok(newOutcome.error instanceof InvalidNewsCandidateCurationError);
    assert.equal(newOutcome.error.message, oldOutcome.error.message);
    assert.equal(newOutcome.error.code, oldOutcome.error.code);
    assert.equal(newOutcome.error.usageEvents[0]?.provider, "test");
    assert.equal("raw" in newOutcome.error.usageEvents[0]!, false);
  }
});
