import assert from "node:assert/strict";
import test from "node:test";

import { createFallbackAiProvider, type FallbackAiProvider } from "../../src/ai/ai-provider-composition.js";
import * as legacyPolicy from "../../src/excluded-topic-policy.js";
import { EvidenceCurationService } from "../../src/research/curation/evidence-curation.engine.js";
import {
  classifyRanked,
  isExplicitConflictEventTitle,
  MAX_SCREENED_ALLOWED,
  MAX_SCREENING_REQUESTS,
  ScreeningBudget,
} from "../../src/research/excluded-topic-policy.js";
import {
  excludedTopicDefinitions,
  EXCLUDED_TOPIC_POLICY_PROMPT_VERSION,
} from "../../src/settings/domain/excluded-topic-classification.js";
import { TypedResearchExecutionGateway } from "../../src/research/typed-research-execution.gateway.js";
import { assertTiersWereJudged, emptyTierReason } from "../../src/scheduler/typed-scheduler-news-workflow.adapter.js";

const NOW = new Date("2026-06-27T00:00:00Z");
const SECRET = "secret-title";
const EXCLUDED = ["war_conflict"];

type Relation = "main_subject" | "incidental" | "unrelated" | "uncertain";
type Generate = (input: Record<string, unknown>) => Promise<unknown>;

const rateLimited = () => Object.assign(new Error("Too Many Requests"), { status: 429 });
const answer = (relation: Relation) => ({
  value: { assessments: [{ topicCode: "war_conflict", relation }] },
  provider: "openai",
  model: "test",
  usageEvents: [],
});
const titleOf = (input: Record<string, unknown>) => (input.input as { article: { title: string } }).article.title;

/** The real provider cascade over fake providers, so its retries are the real ones. */
function cascade(...providers: Generate[]): FallbackAiProvider {
  return createFallbackAiProvider(
    providers.map((generateStructured, index) => ({
      name: ["openai", "gemini"][index], model: "test", generateStructured,
    })) as never,
    { log: { warn() {} }, sleep: async () => {} },
  );
}

const articles = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ title: `${SECRET} ${index}`, summary: "s" }));

test("screening stops at the request limit, and the rest stays unclassified", async () => {
  let requests = 0;
  const budget = new ScreeningBudget();
  const result = await classifyRanked(articles(1_300), {
    excludedTopicCodes: EXCLUDED, budget,
    ai: cascade(async () => { requests += 1; return answer("main_subject"); }),
  });
  assert.equal(requests, MAX_SCREENING_REQUESTS);
  assert.equal(result.stopReason, "request_limit");
  assert.deepEqual(result.allowed, []);
  assert.equal(result.unclassifiedCount, 1_300 - MAX_SCREENING_REQUESTS);

  // The next stage of the same search gets nothing on top.
  const next = await classifyRanked(articles(5), {
    excludedTopicCodes: EXCLUDED, budget, ai: cascade(async () => { throw new Error("must not be asked"); }),
  });
  assert.deepEqual([next.requestCount, next.unclassifiedCount, next.stopReason], [0, 5, "request_limit"]);
});

test("the limit counts fallbacks, and a failing provider is not retried", async () => {
  let openai = 0;
  let gemini = 0;
  const result = await classifyRanked(articles(1_300), {
    excludedTopicCodes: EXCLUDED, budget: new ScreeningBudget(),
    ai: cascade(
      async () => { openai += 1; throw rateLimited(); },
      async () => { gemini += 1; return answer("main_subject"); },
    ),
  });
  assert.equal(openai, 5, "one request an article until the breaker opens");
  assert.equal(openai + gemini, MAX_SCREENING_REQUESTS);
  assert.equal(result.blocked.length, gemini);
});

test("screening stops once enough articles are allowed", async () => {
  const result = await classifyRanked(articles(1_300), {
    excludedTopicCodes: EXCLUDED, budget: new ScreeningBudget(), ai: cascade(async () => answer("unrelated")),
  });
  assert.equal(result.requestCount, MAX_SCREENED_ALLOWED);
  assert.equal(result.allowed.length, MAX_SCREENED_ALLOWED);
  assert.equal(result.stopReason, "enough_allowed");
});

test("a provider that only rate-limits ends the screening and allows nothing", async () => {
  let requests = 0;
  const result = await classifyRanked(articles(1_300), {
    excludedTopicCodes: EXCLUDED, budget: new ScreeningBudget(),
    ai: cascade(async () => { requests += 1; throw rateLimited(); }),
  });
  assert.equal(requests, 5);
  assert.equal(result.stopReason, "provider_unavailable");
  assert.deepEqual(result.allowed, []);
});

test("a provider that never answers is cut off at the time limit", async () => {
  const limits = { requests: 24, allowed: 12, timeMs: 40 };
  const budget = new ScreeningBudget(limits);
  const started = performance.now();
  const result = await classifyRanked(articles(1_300), {
    excludedTopicCodes: EXCLUDED, budget, ai: { generateStructured: () => new Promise(() => {}) },
  });
  assert.ok(performance.now() - started < 2_000);
  assert.equal(result.stopReason, "time_limit");
  assert.deepEqual([result.allowed.length, result.unclassifiedCount], [0, 1_300]);
  assert.equal(budget.exhaustedBy(), "time_limit");
});

test("cancelling the run ends the screening", async () => {
  const controller = new AbortController();
  const result = await classifyRanked(articles(10), {
    excludedTopicCodes: EXCLUDED, budget: new ScreeningBudget(), signal: controller.signal,
    ai: { generateStructured: () => { controller.abort(); return new Promise(() => {}); } },
  });
  assert.deepEqual([result.stopReason, result.allowed.length], ["cancelled", 0]);
});

test("the typed policy judges titles and describes topics as the frozen one does", () => {
  assert.equal(EXCLUDED_TOPIC_POLICY_PROMPT_VERSION, legacyPolicy.EXCLUDED_TOPIC_POLICY_PROMPT_VERSION);
  assert.deepEqual(excludedTopicDefinitions(EXCLUDED), legacyPolicy.excludedTopicDefinitions(EXCLUDED));
  for (const title of [
    "Missile strike kills dozens in border town", "Museum recalls 1943 bombing that hit the city",
    "Ракетний удар: загинули люди", "Luftangriff trifft Stadt", "Bombardeo destruye un hospital",
    "New AI agent released", "", null,
  ]) {
    assert.equal(isExplicitConflictEventTitle(title), legacyPolicy.isExplicitConflictEventTitle(title), String(title));
  }
});

type Found = { title: string; url: string; publishedAt?: string };

/** A search over the given feeds, one publisher each, with everything but the policy faked. */
async function search(
  feeds: Found[][],
  generate: Generate,
  { excludedTopicCodes = EXCLUDED, processed = [] as string[] } = {},
) {
  const seen = { persisted: [] as string[], curated: [] as string[], logs: [] as string[], rejected: [] as string[], refusals: [] as Record<string, unknown>[],
    listed: 0, paidSearches: 0, finished: null as null | { resultCount: number; metadata: Record<string, any> } };
  const unused = async () => { throw new Error("unused"); };
  const sources = feeds.map((_, index) => ({
    id: `source-${index}`, name: `Publisher ${index}`, homepage_url: `https://p${index}.example.com`,
    feed_url: `https://p${index}.example.com/feed`, source_type: "rss", reliability_score: 90, is_primary: true, topic_codes: [],
  }));
  const curation = new EvidenceCurationService(
    async () => [{ address: "93.184.216.34", family: 4 as const }],
    { fetchPinned: async () => new Response(
      `<article><p>${"Extracted article evidence with enough length to pass. ".repeat(6)}</p></article>`,
      { status: 200, headers: { "content-type": "text/html" } },
    ) },
    { async sleep() {} },
    { async generateStructured(input: { input: unknown }) {
      const candidates = (input.input as { candidates: Array<{ id: string; title: string }> }).candidates;
      seen.curated.push(...candidates.map(({ title }) => title));
      return { value: { rankedCandidateIds: candidates.slice(0, 12).map(({ id }) => id) }, provider: "openai", model: "test", usageEvents: [] };
    } } as never,
  );
  const ai = cascade(generate);
  const log = { info: (line: string) => seen.logs.push(line), warn: (line: string) => seen.logs.push(line) };
  const gateway = new TypedResearchExecutionGateway(
    {
      fetchFeed: unused, fetchSourceFeed: unused, fetchReddit: unused, fetchGdelt: unused, searchNews: unused,
      async fetchSource({ sourceId }: { sourceId: string }) {
        return feeds[Number(sourceId.slice(7))].map(({ title, url, publishedAt = "2026-06-26T18:00:00Z" }) => ({
          title, canonicalUrl: url, author: null, publishedAt, summary: "summary", contentHash: url,
        }));
      },
      async discoverFeeds() { return { status: "unsupported", sources: [], usageEvents: [] }; },
    } as never,
    curation,
    { ...ai, async searchNews() { seen.paidSearches += 1; return { items: [], provider: "openai", usageEvents: [] }; } } as never,
    { async listEnabledSources() { return sources; } } as never,
    {
      async startSearchRun() { return { id: "run-1" }; },
      async listProcessedArticleUrls(urls: string[]) { seen.listed += 1; return urls.filter((url) => processed.includes(url)); },
      async createOrResumeArticleCandidate(input: { canonical_url: string; title: string }) {
        seen.persisted.push(input.title);
        return { id: input.canonical_url, metadata: {}, ...input };
      },
      async saveRawContent() { return {}; },
      async transitionArticle(id: string, _from: string, _to: string, change: { metadata: Record<string, any> }) {
        seen.rejected.push(id);
        seen.refusals.push(change.metadata.excluded_topic_policy);
        return {};
      },
      async finishSearchRun(_id: string, details: never) { seen.finished = details; return {}; },
      async failSearchRun() { return {}; },
    } as never,
    { async listRecentPublishedStories() { return []; }, async recordStoryDedupDecision() { return {}; } } as never,
    { async recordAiUsage() { return {}; } } as never,
    () => NOW,
    log,
  );
  const again = (windowHours?: number) => gateway.execute({ input: {
    query: "news", windowHours,
    newsSettings: { languageCode: "en", topicCodes: ["ai"], customTopics: [], excludedTopicCodes, version: 1 },
  } }).catch((error: Error) => error);
  return { seen, again, result: await again() };
}

/** 40 feeds of 32 articles: 1,280 in all, better ranked the lower the article number is. */
const manyFeeds = () => Array.from({ length: 40 }, (_, feed) =>
  Array.from({ length: 32 }, (_, item) => ({
    title: `${SECRET} f${feed} a${item}`,
    url: `https://p${feed}.example.com/${item}`,
    publishedAt: new Date(NOW.valueOf() - (item * 60 + feed + 1) * 60_000).toISOString(),
  })));

test("a search over 1,280 articles finds a lower-ranked allowed one within the limit", async () => {
  let screening = 0;
  let evidence = 0;
  const target = `${SECRET} f20 a0`;
  const { seen, result } = await search(manyFeeds(), async (input) => {
    if (input.requestBudget) screening += 1; else evidence += 1;
    return answer(titleOf(input) === target ? "unrelated" : "main_subject");
  });

  assert.equal((result as { selected: { title: string } }).selected.title, target);
  assert.equal(screening, MAX_SCREENING_REQUESTS);
  assert.equal(evidence, 1, "the full text of the selected article is checked once");
  // Nothing that was not classified as allowed goes any further.
  assert.deepEqual(seen.persisted, [target]);
  assert.deepEqual(seen.curated, [target]);

  const policyLogs = seen.logs.filter((line) => line.includes('"excluded_topic_policy"')).map((line) => JSON.parse(line));
  assert.deepEqual(
    [policyLogs[0].inputCount, policyLogs[0].requestCount, policyLogs[0].eligibleCount, policyLogs[0].blockedCount, policyLogs[0].unclassifiedCount],
    [1_280, 24, 1, 23, 1_256],
  );
  assert.equal(JSON.stringify(policyLogs).includes(SECRET), false);
  assert.equal(JSON.stringify(policyLogs).includes("example.com"), false);
});

test("a search with a rate-limited provider ends after a few requests, without paid search", async () => {
  let requests = 0;
  const { seen, result } = await search(manyFeeds(), async () => { requests += 1; throw rateLimited(); });
  assert.match((result as Error).message, /No recent news candidates remained after excluded-topic policy/);
  assert.equal(requests, 5);
  assert.deepEqual([seen.persisted, seen.paidSearches], [[], 0]);
  // An outage, so the run is reported and tried again instead of ending as a day without news.
  assert.equal(seen.finished?.metadata.reason, "excluded_topic_check_unavailable");
  const reason = emptyTierReason(undefined, result);
  assert.throws(() => assertTiersWereJudged(reason), { code: "excluded_topic_check_unavailable" });
  assert.equal(JSON.stringify(seen.logs).includes("Too Many Requests"), false);
});

test("a search whose articles were all judged and blocked is no outage", async () => {
  const { seen, result } = await search([manyFeeds()[0]], async () => answer("main_subject"));
  assert.equal(seen.finished?.metadata.reason, "excluded_topic_policy");
  const reason = emptyTierReason("excluded_topic_check_unavailable", result);
  assert.equal(reason, "excluded_topic_policy");
  assert.doesNotThrow(() => assertTiersWereJudged(reason));
});

test("the full text still decides: a blocked article is rejected and the next one is taken", async () => {
  let evidence = 0;
  const { seen, result } = await search([manyFeeds()[0].slice(0, 2)], async (input) =>
    answer(!input.requestBudget && evidence++ === 0 ? "uncertain" : "unrelated"));
  assert.equal((result as { selected: { title: string } }).selected.title, `${SECRET} f0 a1`);
  assert.deepEqual(seen.rejected, ["https://p0.example.com/0"]);
});

test("an article mainly about war is refused with its reason, one that mentions war is allowed", async () => {
  const war = "Ceasefire talks collapse as the front line moves";
  const hidden = "What the general said in the interview";
  const mention = "Chip maker opens a plant that the war had delayed";
  const found = [
    "Drone strike kills three in the port city", war, hidden, mention,
  ].map((title, index) => ({
    title,
    url: `https://p0.example.com/${index}`,
    publishedAt: new Date(NOW.valueOf() - (index + 1) * 3_600_000).toISOString(),
  }));
  const { seen, result } = await search([found], async (input) => {
    const title = titleOf(input);
    if (title === mention) return answer("incidental");
    // Only its full text shows what the third one is about.
    if (title === hidden && input.requestBudget) return answer("unrelated");
    return answer("main_subject");
  });

  assert.equal((result as { selected: { title: string } }).selected.title, mention);
  assert.deepEqual(seen.persisted, [hidden, mention]);
  assert.deepEqual(seen.rejected, ["https://p0.example.com/2"]);
  assert.deepEqual(seen.refusals, [{
    stage: "selected_evidence",
    policy_codes: EXCLUDED,
    prompt_version: EXCLUDED_TOPIC_POLICY_PROMPT_VERSION,
    reason: "semantic_main_subject",
    policy_code: "war_conflict",
  }]);
  const recorded = seen.finished!.metadata.excluded_topic_policy;
  assert.deepEqual(
    [recorded.deterministic_blocked_count, recorded.blocked_count, recorded.eligible_count, recorded.evidence_blocked_count],
    [1, 2, 2, 1],
  );
});

test("articles used by earlier runs do not spend the limit", async () => {
  const [feed] = manyFeeds();
  const processed = feed.slice(0, 31).map(({ url }) => url);
  const asked: string[] = [];
  const { result } = await search([feed], async (input) => { asked.push(titleOf(input)); return answer("unrelated"); }, { processed });
  assert.equal((result as { selected: { title: string } }).selected.title, `${SECRET} f0 a31`);
  assert.deepEqual([...new Set(asked)], [`${SECRET} f0 a31`]);

  const none = await search([feed], async () => { throw new Error("must not be asked"); }, { processed: feed.map(({ url }) => url) });
  assert.match((none.result as Error).message, /No new news articles were found/);
  assert.equal(none.seen.paidSearches, 0);
});

test("with no topic excluded no article is classified and the ranking is as before", async () => {
  const { seen, result } = await search(manyFeeds(), async () => { throw new Error("must not be asked"); }, { excludedTopicCodes: [] });
  assert.equal((result as { selected: { title: string } }).selected.title, `${SECRET} f0 a0`);
  assert.equal(seen.persisted.length, 80);
  assert.equal(seen.listed, 0);
  assert.equal(Object.hasOwn(seen.finished!.metadata, "excluded_topic_policy"), false);
  assert.equal(seen.logs.some((line) => line.includes("excluded_topic_policy")), false);
});

test("the wider window goes on below the articles the first one judged", async () => {
  const target = `${SECRET} f30 a0`;
  const asked: string[] = [];
  const { again, result } = await search(manyFeeds(), async (input) => {
    asked.push(titleOf(input));
    return answer(titleOf(input) === target ? "unrelated" : "main_subject");
  });
  assert.equal((result as { code?: string }).code, "excluded_topic_policy");
  assert.equal(((await again(168)) as { selected: { title: string } }).selected.title, target);
  const screened = asked.slice(0, -1);
  assert.equal(new Set(screened).size, screened.length, "no article is asked about twice");
});

test("an outage at the full-text check rejects nothing and is reported", async () => {
  let calls = 0;
  const { seen, result } = await search(manyFeeds(), async () => {
    calls += 1;
    if (calls > 3) throw rateLimited();
    return answer("unrelated");
  });
  assert.equal((result as { code?: string }).code, "excluded_topic_check_unavailable");
  assert.equal(seen.finished?.metadata.reason, "excluded_topic_check_unavailable");
  assert.equal(seen.persisted.length, 3);
  assert.deepEqual(seen.rejected, []);
});

test("an outage on a short list does not lead to paid search", async () => {
  const { seen, result } = await search([manyFeeds()[0].slice(0, 3)], async () => { throw rateLimited(); });
  assert.equal((result as { code?: string }).code, "excluded_topic_check_unavailable");
  assert.equal(seen.paidSearches, 0);
});

test("one unanswered article among judged ones is no outage", async () => {
  let calls = 0;
  const { result } = await search([manyFeeds()[0].slice(0, 10)], async () => {
    calls += 1;
    if (calls === 4) throw rateLimited();
    return answer("main_subject");
  });
  assert.equal((result as { code?: string }).code, "excluded_topic_policy");
});

test("a malformed answer is asked about again by the next run", async () => {
  let calls = 0;
  const { again, result } = await search([manyFeeds()[0].slice(0, 1)], async () => {
    calls += 1;
    return calls === 1
      ? { ...answer("unrelated"), value: { assessments: [{ topicCode: "other", relation: "unrelated" }] } }
      : answer("unrelated");
  });
  assert.equal((result as { code?: string }).code, "excluded_topic_policy");
  assert.equal(((await again()) as { selected: { title: string } }).selected.title, `${SECRET} f0 a0`);
});

test("a valid uncertain answer is not asked about again", async () => {
  let calls = 0;
  const { again, result } = await search([manyFeeds()[0].slice(0, 1)], async () => { calls += 1; return answer("uncertain"); });
  assert.equal((result as { code?: string }).code, "excluded_topic_policy");
  assert.equal((await again() as { code?: string }).code, "excluded_topic_policy");
  assert.equal(calls, 1);
});
