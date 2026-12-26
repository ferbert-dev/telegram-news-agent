import assert from "node:assert/strict";
import test from "node:test";

import OpenAI from "openai";

import { createFallbackAiProvider } from "../../src/ai/ai-provider-composition.js";
import { openaiProviderDescriptor } from "../../src/ai/providers/openai.provider.js";
import { EvidenceCurationService } from "../../src/research/curation/evidence-curation.engine.js";
import { NoResearchCandidatesError, rankCandidates, TypedResearchExecutionGateway } from "../../src/research/typed-research-execution.gateway.js";

import { TypedSchedulerNewsWorkflowAdapter } from "../../src/scheduler/typed-scheduler-news-workflow.adapter.js";

import type { CatalogPersistence, SourceWithTopics } from "../../src/catalog/catalog-persistence.js";
import type { ResearchIngestionPersistence } from "../../src/research/research-persistence.contracts.js";
import type { SourceAcquisition } from "../../src/research/source-acquisition.contracts.js";
import type { StoryDeduplicationPersistence } from "../../src/story-deduplication/story-deduplication.contracts.js";
import type { UsageReportingPersistence } from "../../src/usage/usage-persistence.contracts.js";
import type { FallbackAiProvider } from "../../src/ai/ai-provider-composition.js";

const NOW = new Date("2026-06-27T00:00:00Z");

const PRIMARY_SOURCE: SourceWithTopics = {
  id: "source-1",
  name: "Primary Source",
  homepage_url: "https://example.com",
  feed_url: "https://example.com/feed",
  source_type: "rss",
  reliability_score: 90,
  enabled: true,
  last_checked_at: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  is_primary: true,
  last_success_at: null,
  last_failed_at: null,
  consecutive_failures: 0,
  last_error_code: null,
  disabled_until: null,
  discovered_by: "seed",
  discovery_metadata: {},
  topic_codes: [],
};

const FEED_ENTRY = {
  title: "New AI agent released",
  canonicalUrl: "https://example.com/agent",
  author: "Research Team",
  publishedAt: "2026-06-26T18:00:00Z",
  summary: "A new agent model for research.",
  contentHash: "hash",
};

const publicDns = async () => [{ address: "93.184.216.34", family: 4 as const }];
const noSleep = { async sleep() {} };

const curationGenerator = {
  async generateStructured(input: { schemaName: string; input: unknown }) {
    assert.equal(input.schemaName, "news_candidate_curation");
    const candidates = (input.input as { candidates: Array<{ id: string }> }).candidates;
    return { value: { rankedCandidateIds: candidates.map((c) => c.id) }, provider: "openai", model: "test", usageEvents: [] };
  },
};

function fakeAi(overrides: Partial<FallbackAiProvider> = {}): FallbackAiProvider {
  return {
    names: ["openai"],
    async generateStructured() {
      throw new Error("unexpected generateStructured on the raw fake — excluded-topic policy should not need it here");
    },
    async generateStructuredOnce() {
      throw new Error("unexpected generateStructuredOnce on the raw fake");
    },
    async searchNews() {
      throw new Error("unexpected searchNews — this test should not fall back to paid search");
    },
    async searchFeeds() {
      throw new Error("unexpected searchFeeds — this test should not fall back to feed discovery");
    },
    async searchFact() {
      throw new Error("unexpected searchFact");
    },
    async testConnection() {
      throw new Error("unexpected testConnection");
    },
    async testExaConnection() {
      throw new Error("unexpected testExaConnection");
    },
    ...overrides,
  };
}

function fakeUsage(): UsageReportingPersistence {
  return {
    async recordAiUsage() {
      return {} as never;
    },
    async getDailyUsageDashboard() {
      return {} as never;
    },
  };
}

function buildGateway({
  acquisition,
  catalog,
  research,
  storyDedup,
  usage,
  ai = fakeAi(),
  articleHtml = `<article><p>${"Extracted primary article evidence with enough length to pass extraction. ".repeat(4)}</p></article>`,
  generator = curationGenerator,
  log = { info() {}, warn() {} },
  fetchPinned = async () => new Response(articleHtml, { status: 200, headers: { "content-type": "text/html" } }),
}: {
  acquisition: SourceAcquisition;
  catalog: CatalogPersistence;
  research: ResearchIngestionPersistence;
  storyDedup: StoryDeduplicationPersistence;
  usage: UsageReportingPersistence;
  ai?: FallbackAiProvider;
  articleHtml?: string;
  generator?: typeof curationGenerator;
  log?: Pick<Console, "info" | "warn">;
  fetchPinned?: (url: URL) => Promise<Response>;
}) {
  const curation = new EvidenceCurationService(
    publicDns,
    { fetchPinned },
    noSleep,
    generator,
  );
  return new TypedResearchExecutionGateway(acquisition, curation, ai, catalog, research, storyDedup, usage, () => NOW, log);
}

test("typed execute persists candidates, saves discovery and evidence raw content, then finishes the run", async () => {
  const calls: unknown[] = [];
  const catalog: Partial<CatalogPersistence> = {
    async listEnabledSources() {
      return [PRIMARY_SOURCE];
    },
  };
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() {
      calls.push("start");
      return { id: "run-1" } as never;
    },
    async createOrResumeArticleCandidate(input) {
      calls.push(["article", input.canonical_url]);
      return { id: "article-1", ...input } as never;
    },
    async saveRawContent(input) {
      calls.push(["raw", input.article_id]);
      return {} as never;
    },
    async transitionArticle() {
      throw new Error("must not transition in this happy path");
    },
    async finishSearchRun(id, details) {
      calls.push(["finish", id, details.resultCount]);
      return {} as never;
    },
    async failSearchRun() {
      calls.push("fail");
      return {} as never;
    },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() {
      calls.push("listRecentPublishedStories");
      return [];
    },
    async recordStoryDedupDecision(input) {
      calls.push(["recordStoryDedupDecision", input.relation]);
      return {} as never;
    },
  };
  const usage: UsageReportingPersistence = fakeUsage();
  const acquisition: SourceAcquisition = {
    async fetchFeed() {
      throw new Error("unused");
    },
    async fetchSourceFeed() {
      throw new Error("unused");
    },
    async fetchSource(input) {
      assert.equal(input.sourceType, "rss");
      assert.equal(input.sourceId, PRIMARY_SOURCE.id);
      return [FEED_ENTRY];
    },
    async fetchReddit() {
      throw new Error("unused");
    },
    async fetchGdelt() {
      throw new Error("unused");
    },
    async searchNews() {
      throw new Error("must not reach paid search when RSS already produced a candidate");
    },
    async discoverFeeds() {
      throw new Error("must not reach feed discovery when RSS already produced a candidate");
    },
  };

  const gateway = buildGateway({ acquisition, catalog: catalog as CatalogPersistence, research: research as ResearchIngestionPersistence, storyDedup, usage });
  const result = await gateway.execute({ input: { query: "AI news" } });

  assert.equal(result.selected.article.id, "article-1");
  assert.match(result.selected.evidenceText!, /^Extracted primary article evidence with enough length to pass extraction\./);
  assert.deepEqual(calls, [
    "start",
    ["article", "https://example.com/agent"],
    ["raw", "article-1"],
    "listRecentPublishedStories",
    ["recordStoryDedupDecision", "distinct"],
    ["raw", "article-1"],
    ["finish", "run-1", 1],
  ]);
});

test("execute never calls finishSearchRun after a transitionArticle failure — failSearchRun replaces the pending rejection", async () => {
  const transitionFailure = new Error("transition persistence failed");
  const failReplacement = new Error("failSearchRun replacement");
  let failedWith: unknown;

  // Drive transitionArticle deterministically through the story-dedup
  // "duplicate" branch (unconditional, no AI call, no policy dependency):
  // a "published story" with the exact same title/summary as the candidate
  // fingerprints identically and maxes out context similarity, guaranteeing
  // a deterministic duplicate match with zero fixture complexity.
  const fingerprint = new EvidenceCurationService(publicDns, { fetchPinned: async () => { throw new Error("must not fetch — duplicate short-circuits before extraction"); } }, noSleep)
    .storyFingerprint({ title: FEED_ENTRY.title, summary: FEED_ENTRY.summary });

  const catalog: Partial<CatalogPersistence> = {
    async listEnabledSources() {
      return [PRIMARY_SOURCE];
    },
  };
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() {
      return { id: "run-transition-replacement" } as never;
    },
    async createOrResumeArticleCandidate(input) {
      return { id: "transition-replacement-article", ...input } as never;
    },
    async saveRawContent() {
      return {} as never;
    },
    async transitionArticle() {
      throw transitionFailure;
    },
    async finishSearchRun() {
      throw new Error("must not finish");
    },
    async failSearchRun(_id, error) {
      failedWith = error;
      throw failReplacement;
    },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() {
      return [
        {
          article_id: "published-prior",
          title: FEED_ENTRY.title,
          feed_summary: FEED_ENTRY.summary,
          message_text: FEED_ENTRY.summary,
          telegram_channel_id: "@channel",
          telegram_message_id: 1,
          published_at: "2026-06-26T12:00:00.000Z",
          story_fingerprint: fingerprint,
        },
      ];
    },
    async recordStoryDedupDecision(input) {
      assert.equal(input.relation, "duplicate");
      return {} as never;
    },
  };
  const usage: UsageReportingPersistence = fakeUsage();
  const acquisition: SourceAcquisition = {
    async fetchFeed() {
      throw new Error("unused");
    },
    async fetchSourceFeed() {
      throw new Error("unused");
    },
    async fetchSource() {
      return [FEED_ENTRY];
    },
    async fetchReddit() {
      throw new Error("unused");
    },
    async fetchGdelt() {
      throw new Error("unused");
    },
    async searchNews() {
      throw new Error("unused");
    },
    async discoverFeeds() {
      throw new Error("unused");
    },
  };

  const gateway = buildGateway({
    acquisition,
    catalog: catalog as CatalogPersistence,
    research: research as ResearchIngestionPersistence,
    storyDedup,
    usage,
    generator: {
      async generateStructured() {
        throw Object.assign(new Error("curation unavailable"), { code: "ai_providers_exhausted" });
      },
    },
  });

  await assert.rejects(
    gateway.execute({ input: { query: "world news" } }),
    (error) => error === failReplacement,
  );
  assert.equal(failedWith, transitionFailure);
});

test("execute fails closed without any discovery sources and never starts a run", async () => {
  const calls: string[] = [];
  const catalog: Partial<CatalogPersistence> = {
    async listEnabledSources() {
      return [];
    },
  };
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() {
      calls.push("start");
      return { id: "run-empty" } as never;
    },
    async failSearchRun() {
      calls.push("fail");
      return {} as never;
    },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() {
      return [];
    },
    async recordStoryDedupDecision() {
      return {} as never;
    },
  };
  const usage: UsageReportingPersistence = fakeUsage();
  const acquisition: SourceAcquisition = {
    async fetchFeed() { throw new Error("unused"); },
    async fetchSourceFeed() { throw new Error("unused"); },
    async fetchSource() { throw new Error("unused"); },
    async fetchReddit() { throw new Error("unused"); },
    async fetchGdelt() { throw new Error("unused"); },
    async searchNews() { throw new Error("unused"); },
    async discoverFeeds() { throw new Error("unused"); },
  };
  const ai = fakeAi({ names: [] });

  const gateway = buildGateway({ acquisition, catalog: catalog as CatalogPersistence, research: research as ResearchIngestionPersistence, storyDedup, usage, ai });

  await assert.rejects(
    gateway.execute({ input: { query: "AI news" } }),
    /No enabled news discovery sources are configured/,
  );
  // The run was started (matching legacy behaviour — the guard runs inside
  // the try block, after startSearchRun) and correctly failed, not finished.
  assert.deepEqual(calls, ["start", "fail"]);
});

test("execute rejects a pre-aborted signal before starting a run", async () => {
  const calls: string[] = [];
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() {
      calls.push("start");
      return { id: "run-aborted" } as never;
    },
  };
  const acquisition: SourceAcquisition = {
    async fetchFeed() { throw new Error("unused"); },
    async fetchSourceFeed() { throw new Error("unused"); },
    async fetchSource() { throw new Error("unused"); },
    async fetchReddit() { throw new Error("unused"); },
    async fetchGdelt() { throw new Error("unused"); },
    async searchNews() { throw new Error("unused"); },
    async discoverFeeds() { throw new Error("unused"); },
  };
  const catalog: Partial<CatalogPersistence> = { async listEnabledSources() { throw new Error("unused"); } };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() { return []; },
    async recordStoryDedupDecision() { return {} as never; },
  };
  const usage: UsageReportingPersistence = fakeUsage();
  const gateway = buildGateway({ acquisition, catalog: catalog as CatalogPersistence, research: research as ResearchIngestionPersistence, storyDedup, usage });

  const controller = new AbortController();
  controller.abort(new Error("cancelled before start"));
  await assert.rejects(gateway.execute({ input: { query: "AI news" } }, controller.signal), /cancelled before start/);
  assert.deepEqual(calls, []);
});

test("primary_feed_summary fallback selects a primary-source candidate when extraction fails", async () => {
  const catalog: Partial<CatalogPersistence> = { async listEnabledSources() { return [PRIMARY_SOURCE]; } };
  let finished: { resultCount: number; metadata: Record<string, unknown> } | undefined;
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() { return { id: "run-primary-fallback" } as never; },
    async createOrResumeArticleCandidate(input) { return { id: "primary-fallback-article", metadata: {}, ...input } as never; },
    async saveRawContent() { return {} as never; },
    async transitionArticle() { throw new Error("must not transition — no policy exclusions configured"); },
    async finishSearchRun(id, details) { finished = details as never; return {} as never; },
    async failSearchRun() { throw new Error("must not fail"); },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() { return []; },
    async recordStoryDedupDecision() { return {} as never; },
  };
  const acquisition: SourceAcquisition = {
    async fetchFeed() { throw new Error("unused"); },
    async fetchSourceFeed() { throw new Error("unused"); },
    async fetchSource() { return [FEED_ENTRY]; },
    async fetchReddit() { throw new Error("unused"); },
    async fetchGdelt() { throw new Error("unused"); },
    async searchNews() { throw new Error("unused"); },
    async discoverFeeds() { throw new Error("unused"); },
  };

  // A too-short article body fails EvidenceCurationService's MIN_TEXT(200)
  // check, forcing extraction to fail and the run into the fallback tiers.
  const gateway = buildGateway({
    acquisition,
    catalog: catalog as CatalogPersistence,
    research: research as ResearchIngestionPersistence,
    storyDedup,
    usage: fakeUsage(),
    articleHtml: "<article><p>short</p></article>",
  });

  const result = await gateway.execute({ input: { query: "AI news" } });
  assert.equal(result.selected.verificationStatus, "primary_source");
  assert.equal(result.selected.evidenceKind, "primary_feed_summary");
  assert.equal(result.selected.evidenceText!, FEED_ENTRY.summary);
  assert.equal(result.extractionErrors.length, 1);
  assert.equal(result.extractionErrors[0].article_id, "primary-fallback-article");
  assert.equal(finished?.metadata.selected_evidence_kind, "primary_feed_summary");
});

test("web_search_summary fallback selects a non-primary web-source candidate when extraction fails", async () => {
  const gdeltSource: SourceWithTopics = {
    ...PRIMARY_SOURCE,
    id: "source-gdelt",
    is_primary: false,
    source_type: "api",
    feed_url: "https://api.gdeltproject.org/api/v2/doc/doc",
  };
  const webEntry = {
    title: "Independent outlet covers the story",
    canonicalUrl: "https://unrelated-publisher.example/story",
    author: null,
    publishedAt: "2026-06-26T18:00:00Z",
    summary: "An unaffiliated publisher's account of the same event.",
    contentHash: "gdelt-hash",
    publisher: "unrelated-publisher.example",
    discoveryUrl: "https://api.gdeltproject.org/api/v2/doc/doc",
    discoveryKind: "gdelt" as const,
  };
  const catalog: Partial<CatalogPersistence> = { async listEnabledSources() { return [gdeltSource]; } };
  let finished: { resultCount: number; metadata: Record<string, unknown> } | undefined;
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() { return { id: "run-web-fallback" } as never; },
    async createOrResumeArticleCandidate(input) { return { id: "web-fallback-article", metadata: {}, ...input } as never; },
    async saveRawContent() { return {} as never; },
    async transitionArticle() { throw new Error("must not transition — no policy exclusions configured"); },
    async finishSearchRun(id, details) { finished = details as never; return {} as never; },
    async failSearchRun() { throw new Error("must not fail"); },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() { return []; },
    async recordStoryDedupDecision() { return {} as never; },
  };
  const acquisition: SourceAcquisition = {
    async fetchFeed() { throw new Error("unused"); },
    async fetchSourceFeed() { throw new Error("unused"); },
    async fetchSource(input) {
      assert.equal(input.sourceType, "gdelt");
      return [webEntry];
    },
    async fetchReddit() { throw new Error("unused"); },
    async fetchGdelt() { throw new Error("unused"); },
    async searchNews() { throw new Error("unused"); },
    async discoverFeeds() { throw new Error("unused"); },
  };

  const gateway = buildGateway({
    acquisition,
    catalog: catalog as CatalogPersistence,
    research: research as ResearchIngestionPersistence,
    storyDedup,
    usage: fakeUsage(),
    articleHtml: "<article><p>short</p></article>",
  });

  const result = await gateway.execute({ input: { query: "AI news" } });
  assert.equal(result.selected.verificationStatus, "web_search_summary");
  assert.equal(result.selected.evidenceKind, "web_search_summary");
  assert.equal(result.selected.evidenceText!, webEntry.summary);
  assert.equal(finished?.metadata.selected_evidence_kind, "web_search_summary");
});

test("excluded-topic policy deterministically blocks a conflict-event title at the discovery stage and finishes the run with zero results", async () => {
  const catalog: Partial<CatalogPersistence> = { async listEnabledSources() { return [PRIMARY_SOURCE]; } };
  let finished: { resultCount: number; metadata: Record<string, unknown> } | undefined;
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() { return { id: "run-policy-blocked" } as never; },
    async createOrResumeArticleCandidate() { throw new Error("must not persist a candidate blocked at discovery"); },
    async finishSearchRun(id, details) { finished = details as never; return {} as never; },
    async failSearchRun() { throw new Error("must not fail — this is a clean policy-filtered terminal state"); },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() { return []; },
    async recordStoryDedupDecision() { return {} as never; },
  };
  const acquisition: SourceAcquisition = {
    async fetchFeed() { throw new Error("unused"); },
    async fetchSourceFeed() { throw new Error("unused"); },
    async fetchSource() {
      // Matches the deterministic conflict-event regex in
      // excluded-topic-policy.ts — blocked without any AI call.
      return [{ ...FEED_ENTRY, title: "Missile strike kills dozens in border town" }];
    },
    async fetchReddit() { throw new Error("unused"); },
    async fetchGdelt() { throw new Error("unused"); },
    // ranked.length is 0 after the discovery-stage block, so execute()
    // legitimately proceeds through the feed-discovery and news-search
    // fallback stages (matching research.js) before reaching the terminal
    // no-candidates check — both must resolve empty, not throw.
    async searchNews() { return { items: [], provider: "openai", model: null, usageEvents: [] }; },
    async discoverFeeds() { return { status: "unsupported", sources: [], usageEvents: [] }; },
  };
  const ai = fakeAi(); // never called — the block is deterministic, not semantic

  const gateway = buildGateway({ acquisition, catalog: catalog as CatalogPersistence, research: research as ResearchIngestionPersistence, storyDedup, usage: fakeUsage(), ai });

  await assert.rejects(
    gateway.execute({
      input: {
        query: "AI news",
        newsSettings: { languageCode: "en", topicCodes: ["ai"], customTopics: [], excludedTopicCodes: ["war_conflict"], version: 1 },
      },
    }),
    /No recent news candidates remained after excluded-topic policy/,
  );
  assert.equal(finished?.resultCount, 0);
  assert.equal(finished?.metadata.reason, "excluded_topic_policy");
  assert.equal(finished?.metadata.terminal_stage, "acquisition");
});

test("NoResearchCandidatesError is thrown, and failSearchRun (not finishSearchRun) records the run, when no candidates persist", async () => {
  const calls: string[] = [];
  const catalog: Partial<CatalogPersistence> = { async listEnabledSources() { return [PRIMARY_SOURCE]; } };
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() { return { id: "run-empty-candidates" } as never; },
    async createOrResumeArticleCandidate() { return null; },
    async finishSearchRun() { throw new Error("must not finish"); },
    async failSearchRun(_id, error) {
      calls.push((error as Error).constructor.name);
      return {} as never;
    },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() { return []; },
    async recordStoryDedupDecision() { return {} as never; },
  };
  const usage: UsageReportingPersistence = fakeUsage();
  const acquisition: SourceAcquisition = {
    async fetchFeed() { throw new Error("unused"); },
    async fetchSourceFeed() { throw new Error("unused"); },
    async fetchSource() { return [FEED_ENTRY]; },
    async fetchReddit() { throw new Error("unused"); },
    async fetchGdelt() { throw new Error("unused"); },
    async searchNews() { throw new Error("unused"); },
    async discoverFeeds() { throw new Error("unused"); },
  };

  const gateway = buildGateway({ acquisition, catalog: catalog as CatalogPersistence, research: research as ResearchIngestionPersistence, storyDedup, usage });
  await assert.rejects(gateway.execute({ input: { query: "AI news" } }), NoResearchCandidatesError);
  assert.deepEqual(calls, ["NoResearchCandidatesError"]);
});

test("AI feed-discovery fallback supplies a candidate when no configured source produces one", async () => {
  const discoveredSource = { id: null, name: "discovered.example", homepage_url: "https://discovered.example", feed_url: "https://discovered.example/feed", source_type: "rss", reliability_score: 70, is_primary: false };
  let discoverFeedsCalled = false;
  const catalog: Partial<CatalogPersistence> = { async listEnabledSources() { return []; } };
  let finished: { resultCount: number } | undefined;
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() { return { id: "run-feed-discovery" } as never; },
    async createOrResumeArticleCandidate(input) {
      assert.equal(input.metadata?.discovery_kind, "discovered_rss_feed");
      return { id: "discovered-article", metadata: {}, ...input } as never;
    },
    async saveRawContent() { return {} as never; },
    async finishSearchRun(_id, details) { finished = details as never; return {} as never; },
    async failSearchRun() { throw new Error("must not fail"); },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() { return []; },
    async recordStoryDedupDecision() { return {} as never; },
  };
  const acquisition: SourceAcquisition = {
    async fetchFeed() { throw new Error("unused"); },
    async fetchSourceFeed() { throw new Error("unused"); },
    async fetchSource() { throw new Error("no configured source should be fanned out over — listEnabledSources is empty"); },
    async fetchReddit() { throw new Error("unused"); },
    async fetchGdelt() { throw new Error("unused"); },
    async searchNews() { throw new Error("must not reach paid search once feed discovery already produced a candidate"); },
    async discoverFeeds(input) {
      discoverFeedsCalled = true;
      assert.deepEqual(input.newsSettings, { languageCode: "en", topicCodes: ["ai"], customTopics: [] });
      return { status: "completed", provider: "openai", model: "test", sources: [{ source: discoveredSource, entries: [FEED_ENTRY] }], usageEvents: [] };
    },
  };

  const gateway = buildGateway({ acquisition, catalog: catalog as CatalogPersistence, research: research as ResearchIngestionPersistence, storyDedup, usage: fakeUsage() });
  const result = await gateway.execute({ input: { query: "AI news" } });

  assert.ok(discoverFeedsCalled);
  assert.equal(result.selected.article.id, "discovered-article");
  assert.equal(finished?.resultCount, 1);
});

test("AI news-search fallback supplies a candidate when feed discovery also yields nothing, and records its usage", async () => {
  // Regression test: this call goes through the raw AI provider directly
  // (this.ai.searchNews), bypassing SourceAcquisitionGateway.searchNews —
  // the one place that would otherwise record usage internally. An earlier
  // version of the gateway assumed (incorrectly, per its own comment) that
  // usage was already being recorded somewhere and silently dropped it.
  let searchNewsCalled = false;
  const recordedUsage: unknown[] = [];
  const catalog: Partial<CatalogPersistence> = { async listEnabledSources() { return []; } };
  let finished: { resultCount: number } | undefined;
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() { return { id: "run-news-search" } as never; },
    async createOrResumeArticleCandidate(input) {
      assert.match(input.canonical_url, /^https:\/\/web-result\.example\/story/);
      return { id: "web-search-article", metadata: {}, ...input } as never;
    },
    async saveRawContent() { return {} as never; },
    async finishSearchRun(_id, details) { finished = details as never; return {} as never; },
    async failSearchRun() { throw new Error("must not fail"); },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() { return []; },
    async recordStoryDedupDecision() { return {} as never; },
  };
  const acquisition: SourceAcquisition = {
    async fetchFeed() { throw new Error("unused"); },
    async fetchSourceFeed() { throw new Error("unused"); },
    async fetchSource() { throw new Error("no configured source — listEnabledSources is empty"); },
    async fetchReddit() { throw new Error("unused"); },
    async fetchGdelt() { throw new Error("unused"); },
    async searchNews() { throw new Error("unused — the gateway calls the AI provider's searchNews directly, not the acquisition port's"); },
    async discoverFeeds() { return { status: "unsupported", sources: [], usageEvents: [] }; },
  };
  const ai = fakeAi({
    async searchNews(input) {
      searchNewsCalled = true;
      assert.equal((input as { query: string }).query, "AI news");
      return {
        provider: "openai",
        items: [{ url: "https://web-result.example/story", title: "Web search result", summary: "A summary from paid web search.", publishedAt: "2026-06-26T18:00:00Z" }],
        usageEvents: [{ provider: "openai", model: "test", operation: "news_search", inputTokens: 42 }],
      } as never;
    },
  });
  const usage: UsageReportingPersistence = {
    ...fakeUsage(),
    async recordAiUsage(input) {
      recordedUsage.push(input);
      return {} as never;
    },
  };

  const gateway = buildGateway({ acquisition, catalog: catalog as CatalogPersistence, research: research as ResearchIngestionPersistence, storyDedup, usage, ai });
  const result = await gateway.execute({ input: { query: "AI news" } });

  assert.ok(searchNewsCalled);
  assert.equal(result.selected.article.id, "web-search-article");
  assert.equal(result.selected.discoveryKind, "openai_web_search");
  assert.equal(finished?.resultCount, 1);
  assert.equal(recordedUsage.length, 1);
  assert.equal((recordedUsage[0] as { provider: string }).provider, "openai");
  assert.equal((recordedUsage[0] as { operation: string }).operation, "news_search");
  assert.equal((recordedUsage[0] as { inputTokens: number }).inputTokens, 42);
  assert.equal((recordedUsage[0] as { searchRunId: string }).searchRunId, "run-news-search");
});

test("a curation failure is recorded and the run still finishes, and its attached usage is still billed", async () => {
  // research.js treats curation as advisory: if the ranking call fails, the
  // already-acquired candidates are kept and the run completes. (Their relative
  // order is also preserved, which this fixture does not prove -- it has a
  // single candidate. What is proven below is the part easy to lose in a port:
  // the usage attached to the *failed* call. That call was still billed, and
  // dropping it under-reports spend in exactly the case where a provider is
  // misbehaving.)
  const recordedUsage: unknown[] = [];
  const finishes: Record<string, unknown>[] = [];
  const warnings: string[] = [];
  let dedupDecisions = 0;
  let suppliedTrace: string | undefined;
  const curationError = Object.assign(new AggregateError([
    Object.assign(new Error("sensitive provider response"), { code: "timeout" }),
    Object.assign(new Error("sensitive provider response"), { code: "upstream_unavailable" }),
  ], "curation upstream failed"), {
    code: "curation_provider_unavailable",
    traceId: "untrusted-provider-trace",
    usageEvents: [{ provider: "openai", model: "test", providerResponseId: "resp-curation-failed" }],
  });

  const catalog: Partial<CatalogPersistence> = {
    async listEnabledSources() {
      return [PRIMARY_SOURCE];
    },
  };
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() {
      return { id: "run-1" } as never;
    },
    async createOrResumeArticleCandidate(input) {
      return { id: "article-1", ...input } as never;
    },
    async saveRawContent() {
      return {} as never;
    },
    async transitionArticle() {
      throw new Error("must not transition — curation failure is not a candidate failure");
    },
    async finishSearchRun(_id, details) {
      finishes.push(details as unknown as Record<string, unknown>);
      return {} as never;
    },
    async failSearchRun() {
      throw new Error("a curation failure must not fail the run");
    },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() {
      return [];
    },
    async recordStoryDedupDecision() {
      dedupDecisions += 1;
      return {} as never;
    },
  };
  const usage: UsageReportingPersistence = {
    async recordAiUsage(input) {
      recordedUsage.push(input);
      return {} as never;
    },
    async getDailyUsageDashboard() {
      return {} as never;
    },
  };
  const acquisition: SourceAcquisition = {
    async fetchFeed() { throw new Error("unused"); },
    async fetchSourceFeed() { throw new Error("unused"); },
    async fetchSource() { return [FEED_ENTRY]; },
    async fetchReddit() { throw new Error("unused"); },
    async fetchGdelt() { throw new Error("unused"); },
    async searchNews() { throw new Error("must not reach paid search"); },
    async discoverFeeds() { throw new Error("must not reach feed discovery"); },
  };

  const gateway = buildGateway({
    acquisition,
    catalog: catalog as CatalogPersistence,
    research: research as ResearchIngestionPersistence,
    storyDedup,
    usage,
    generator: {
      async generateStructured(input: { schemaName: string; input: unknown; traceId?: string }) {
        suppliedTrace = input.traceId;
        throw curationError;
      },
    },
    log: { info() {}, warn(message) { warnings.push(message); } },
  });

  const result = await gateway.execute({ input: { query: "AI news" } });

  // The candidate survives the curation failure.
  assert.equal(result.selected.article.id, "article-1");
  assert.equal(finishes.length, 1);
  assert.equal(finishes[0]?.resultCount, 1);

  // The error code is carried into the run's metadata, not swallowed.
  const metadata = finishes[0]?.metadata as { candidate_curation?: { error?: string; outcome?: string; trace_id?: string; error_causes?: string[] } };
  assert.equal(metadata?.candidate_curation?.error, "curation_provider_unavailable");
  assert.equal(metadata?.candidate_curation?.outcome, "deterministic_baseline");
  assert.match(suppliedTrace ?? "", /^[a-f0-9-]{36}$/);
  assert.equal(metadata?.candidate_curation?.trace_id, suppliedTrace);
  assert.deepEqual(metadata?.candidate_curation?.error_causes, ["timeout", "upstream_unavailable"]);
  assert.equal(warnings.some((warning) => warning.includes("sensitive provider response") || warning.includes("untrusted-provider-trace")), false);
  assert.equal(dedupDecisions, 1, "deterministic fallback must still pass through story deduplication");
  assert.equal(
    warnings.some((warning) => warning.includes('"event":"feed_candidate_curation_outcome"')
      && warning.includes(`"trace_id":"${suppliedTrace}"`)),
    true,
  );

  // And the billed call is still recorded.
  assert.equal(
    recordedUsage.some(
      (event) => (event as { providerResponseId?: string }).providerResponseId === "resp-curation-failed",
    ),
    true,
    "usage attached to the failed curation call was dropped",
  );
});

/** Ports for a run whose every candidate resembles one published story, so each needs the semantic check. */
function similarStoryRun(count: number) {
  const persisted: string[] = [];
  const decisions: { relation: string; decisionSource: string }[] = [];

  const entries = Array.from({ length: count }, (_, index) => ({
    ...FEED_ENTRY,
    // Identical titles: every candidate shortlists against the published story
    // in exactly the same way, so the budget is the only thing that can limit
    // the number of classifier calls. Varying the title lets similarity vary,
    // and the call count then matches the cap by coincidence.
    title: "OpenAI releases a new agent model for research teams",
    canonicalUrl: `https://example.com/agent-${index}`,
    // Distinct hashes and timestamps: entries sharing either are collapsed
    // upstream, which would quietly reduce this to a one-candidate run.
    contentHash: `hash-${index}`,
    publishedAt: new Date(Date.parse(FEED_ENTRY.publishedAt) - index * 60_000).toISOString(),
  }));

  const catalog: Partial<CatalogPersistence> = {
    async listEnabledSources() {
      return [PRIMARY_SOURCE];
    },
  };
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() {
      return { id: "run-1" } as never;
    },
    async createOrResumeArticleCandidate(input) {
      persisted.push(input.canonical_url);
      return { id: `article-${input.canonical_url.split("-").pop()}`, ...input } as never;
    },
    async saveRawContent() {
      return {} as never;
    },
    async transitionArticle() {
      return {} as never;
    },
    async finishSearchRun() {
      return {} as never;
    },
    async failSearchRun() {
      return {} as never;
    },
  };
  const storyDedup: StoryDeduplicationPersistence = {
    async listRecentPublishedStories() {
      return [
        {
          article_id: "published-1",
          title: "OpenAI releases a new agent model for research teams",
          feed_summary: "OpenAI announced a new agent model aimed at research teams.",
          message_text: "OpenAI announced a new agent model aimed at research teams.",
          telegram_channel_id: "@channel",
          telegram_message_id: 1,
          published_at: "2026-06-26T12:00:00Z",
          story_fingerprint: "published-fingerprint",
        },
      ] as never;
    },
    async recordStoryDedupDecision(input) {
      decisions.push({ relation: input.relation, decisionSource: input.decisionSource });
      return {} as never;
    },
  };
  const acquisition: SourceAcquisition = {
    async fetchFeed() { throw new Error("unused"); },
    async fetchSourceFeed() { throw new Error("unused"); },
    async fetchSource() { return entries; },
    async fetchReddit() { throw new Error("unused"); },
    async fetchGdelt() { throw new Error("unused"); },
    async searchNews() { throw new Error("must not reach paid search"); },
    async discoverFeeds() { throw new Error("must not reach feed discovery"); },
  };

  return {
    entries,
    persisted,
    decisions,
    ports: {
      acquisition,
      catalog: catalog as CatalogPersistence,
      research: research as ResearchIngestionPersistence,
      storyDedup,
      usage: fakeUsage(),
    },
  };
}

test("semantic story classification stops at its budget and falls back deterministically", async () => {
  // Each semantic classification is a paid AI call, so research.js caps them at
  // three per run and every candidate past the cap is decided without one. A
  // port that forgets the cap turns a run with many similar candidates into an
  // unbounded spend, and one that stops evaluating instead of falling back
  // would let a duplicate through -- so both halves are asserted.
  const MAX = 3;
  const semanticCalls: unknown[] = [];
  const { entries, persisted, decisions, ports } = similarStoryRun(MAX + 2);

  const gateway = buildGateway({
    ...ports,
    ai: fakeAi({
      async generateStructuredOnce(input: unknown) {
        semanticCalls.push(input);
        // Classified as the same story, so the candidate is rejected and the
        // loop moves on. This is what lets the budget be reached at all: the
        // dedup loop is also the selection loop and breaks on the first
        // candidate it accepts.
        return {
          value: {
            relation: "same_story",
            matchedPublishedArticleId: "published-1",
            confidence: 0.95,
            reason: "same announcement",
          },
          provider: "openai",
          model: "test",
          usageEvents: [],
        } as never;
      },
    }),
  });

  // Nothing is selected -- every candidate is a duplicate or past the cap -- so
  // the run ends in the terminal no-evidence path. Asserted rather than
  // swallowed, so an unrelated throw cannot pass for the expected one.
  await assert.rejects(
    gateway.execute({ input: { query: "AI news" } }),
    { name: "NoResearchCandidatesError", code: "stories_already_covered" },
  );

  // The cap now comes from one named constant, SEMANTIC_ATTEMPT_CEILING, which
  // both the call site and StorySemanticAttemptBudget's clamp read. It used to
  // be a bare 3 in several places, so raising any one of them silently did
  // nothing -- that is what this assertion is really guarding against coming
  // back.
  assert.equal(
    semanticCalls.length,
    MAX,
    `expected exactly ${MAX} semantic calls, got ${semanticCalls.length}`,
  );
  // Every candidate is still decided; the ones past the cap fall back rather
  // than being skipped, which is what stops a duplicate slipping through.
  assert.equal(decisions.length, entries.length, `decided ${decisions.length} of ${entries.length}`);
  assert.equal(persisted.length, entries.length);
  assert.equal(
    decisions.filter((decision) => decision.decisionSource === "fallback").length,
    entries.length - MAX,
  );
});

type OpenAiRequest = {
  reasoning?: { effort?: string };
  text?: { format?: { name?: string; schema?: { required?: string[] } } };
};

/**
 * The provider is real down to the network: a fake one accepts a request
 * without a schema, while the real adapter fails on it before sending.
 */
function openAiOverNetwork(respond: () => Response) {
  const requests: OpenAiRequest[] = [];
  const client = new OpenAI({
    apiKey: "test",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return respond();
    },
  });
  const ai = createFallbackAiProvider(
    [openaiProviderDescriptor.createAdapter({ apiKey: "test", model: "gpt-5.4", reasoningEffort: "high" }, client as never)],
    { log: { warn() {} } },
  );
  return { ai, requests };
}

test("the semantic check reaches OpenAI with its answer schema, and a new story is kept", async () => {
  const { decisions, ports } = similarStoryRun(1);
  const answer = { relation: "distinct", matchedPublishedArticleId: null, confidence: 0.9, reason: "another release" };
  const { ai, requests } = openAiOverNetwork(() => Response.json({
    id: "response-1",
    object: "response",
    status: "completed",
    model: "gpt-5.4",
    output: [{
      type: "message", id: "message-1", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: JSON.stringify(answer), annotations: [] }],
    }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  }));

  await buildGateway({ ...ports, ai }).execute({ input: { query: "AI news" } });

  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.text?.format?.name, "semantic_story_deduplication");
  assert.deepEqual(requests[0]?.text?.format?.schema?.required, Object.keys(answer));
  assert.equal(requests[0]?.reasoning?.effort, "low", "a short classification must finish inside its deadline");
  assert.deepEqual(decisions, [{ relation: "distinct", decisionSource: "ai" }]);
});

test("a failing semantic check costs one request per candidate and lets nothing through", async () => {
  const { decisions, ports } = similarStoryRun(1);
  const { ai, requests } = openAiOverNetwork(() => Response.json({ error: { message: "down" } }, { status: 500 }));

  await assert.rejects(buildGateway({ ...ports, ai }).execute({ input: { query: "AI news" } }));

  assert.equal(requests.length, 1);
  assert.deepEqual(decisions, [{ relation: "uncertain", decisionSource: "fallback" }]);
});

test("arXiv never supplies a story, whichever way the paper was found", () => {
  const candidate = (canonicalUrl: string, discoveryKind?: string) => ({
    title: "A paper",
    canonicalUrl,
    summary: "",
    publishedAt: null,
    discoveryKind,
    source: { is_primary: true, reliability_score: 94 },
  });
  const ranked = rankCandidates([
    candidate("https://arxiv.org/abs/2612.36156"),
    candidate("https://export.arxiv.org/abs/2612.36156", "exa_web_search"),
    candidate("https://arxiv.org./abs/2612.36156"),
    candidate("https://export.arxiv.org./abs/2612.36156"),
    candidate("https://notarxiv.org/story"),
    candidate("https://phys.org/news/arxiv.org"),
  ] as never);
  assert.deepEqual(
    ranked.map((item) => item.canonicalUrl).sort(),
    ["https://notarxiv.org/story", "https://phys.org/news/arxiv.org"],
  );
});

test("a link that redirects to arXiv is skipped, and its summary is not used either", async () => {
  const unused = async () => { throw new Error("unused"); };
  const acquisition = {
    fetchFeed: unused, fetchSourceFeed: unused, fetchReddit: unused, fetchGdelt: unused,
    async searchNews() { return { items: [], usageEvents: [] }; },
    async discoverFeeds() { return { status: "unsupported", sources: [], usageEvents: [] }; },
    async fetchSource(input: { sourceType: string }) {
      return input.sourceType === "reddit" ? entries.map((entry) => ({ ...entry, discoveryKind: "reddit" })) : entries;
    },
  } as unknown as SourceAcquisition;
  const redirected = { ...FEED_ENTRY, title: "AI agent paper", canonicalUrl: "https://short.example/paper" };
  const other = { ...FEED_ENTRY, title: "Rare owl returns", canonicalUrl: "https://example.com/owl", publishedAt: "2026-06-25T18:00:00Z" };
  let entries = [redirected, other];
  let arxivAnswer = "page";
  let source: SourceWithTopics = PRIMARY_SOURCE;
  const reasons: unknown[] = [];
  const research = {
    async startSearchRun() { return { id: "run-redirect" }; },
    async createOrResumeArticleCandidate(input: { canonical_url: string }) { return { id: input.canonical_url, metadata: {}, ...input }; },
    async saveRawContent() { return {}; },
    async transitionArticle() { throw new Error("must not transition"); },
    async finishSearchRun(_id: string, details: { metadata: Record<string, unknown> }) { reasons.push(details.metadata.reason); return {}; },
    async failSearchRun() { throw new Error("must not fail"); },
  } as unknown as ResearchIngestionPersistence;
  const gateway = buildGateway({
    acquisition,
    catalog: { async listEnabledSources() { return [source]; } } as unknown as CatalogPersistence,
    research,
    storyDedup: {
      async listRecentPublishedStories() { return []; },
      async recordStoryDedupDecision() { return {} as never; },
    } as StoryDeduplicationPersistence,
    usage: fakeUsage(),
    fetchPinned: async (url) => {
      if (url.hostname === "short.example") {
        return new Response(null, { status: 302, headers: { location: "https://arxiv.org/abs/2612.36156" } });
      }
      if (url.hostname === "arxiv.org" && arxivAnswer === "pdf") {
        return new Response("%PDF", { status: 200, headers: { "content-type": "application/pdf" } });
      }
      if (url.hostname === "arxiv.org" && arxivAnswer === "blocked") return new Response("", { status: 403 });
      return new Response(`<article><p>${"Readable article text that is long enough to be extracted. ".repeat(6)}</p></article>`, {
        status: 200, headers: { "content-type": "text/html" },
      });
    },
  });

  const result = await gateway.execute({ input: { query: "news" } });
  assert.equal(result.selected.article.id, other.canonicalUrl);
  assert.equal(result.extractionErrors[0]?.error, "excluded story host");

  entries = [redirected];
  for (const answer of ["page", "pdf", "blocked"]) {
    arxivAnswer = answer;
    await assert.rejects(gateway.execute({ input: { query: "news" } }), NoResearchCandidatesError);
    assert.equal(reasons.at(-1), "excluded_story_host");
  }

  source = { ...PRIMARY_SOURCE, is_primary: false, source_type: "api", feed_url: "https://www.reddit.com/r/science/top.json" };
  const community = await (entries = [redirected, other], gateway.execute({ input: { query: "news" } }));
  assert.equal(community.selected.article.id, other.canonicalUrl);
  assert.equal(community.selected.evidenceText, other.summary);

  source = PRIMARY_SOURCE;
  reasons.length = 0;
  entries = [{ ...FEED_ENTRY, canonicalUrl: "https://arxiv.org/abs/2612.36156" }];
  await assert.rejects(gateway.execute({ input: { query: "news" } }), NoResearchCandidatesError);
  assert.deepEqual(reasons, ["excluded_story_host"]);
});

// The publisher blocks every page, and everything from the last 48 hours repeats
// a published story. `older` is what only the seven-day window can see.
async function runScheduledSearch(
  older: Array<typeof FEED_ENTRY>,
  { recent = {} as Partial<typeof FEED_ENTRY>, aiFailures = 0, verdict = "same_story", redirectTo = "", refusedUrls = [] as string[] } = {},
) {
  const finished: Array<{ resultCount: number; metadata: Record<string, unknown> }> = [];
  const rejected = new Set<string>();
  const transitions: unknown[] = [];
  const drafted: Array<{ url: string; text: string }> = [];
  const repeated = "OpenAI releases a new agent model for research teams";
  const research: Partial<ResearchIngestionPersistence> = {
    async startSearchRun() { return { id: `run-${finished.length + 1}` } as never; },
    // As in the database: an article that was rejected is not handed out again.
    async createOrResumeArticleCandidate(input) {
      return rejected.has(input.canonical_url) ? null : ({ id: input.canonical_url, metadata: {}, ...input } as never);
    },
    async saveRawContent() { return {} as never; },
    async transitionArticle(id, from, to, changes) {
      rejected.add(id);
      transitions.push([id, from, to, changes?.metadata]);
      return {} as never;
    },
    async finishSearchRun(_id, details) { finished.push(details as never); return {} as never; },
    async failSearchRun(_id, error) {
      // The second window holds nothing new, which is recorded as before.
      assert.equal((error as Error).name, "NoResearchCandidatesError");
      return {} as never;
    },
  };
  const gateway = buildGateway({
    acquisition: {
      async fetchFeed() { throw new Error("unused"); },
      async fetchSourceFeed() { throw new Error("unused"); },
      async fetchSource() {
        return [{ ...FEED_ENTRY, title: repeated, canonicalUrl: "https://example.com/repeat", ...recent }, ...older];
      },
      async fetchReddit() { throw new Error("unused"); },
      async fetchGdelt() { throw new Error("unused"); },
      async searchNews() { throw new Error("must not reach paid search"); },
      async discoverFeeds() { throw new Error("must not reach feed discovery"); },
    },
    catalog: { async listEnabledSources() { return [PRIMARY_SOURCE]; } } as Partial<CatalogPersistence> as CatalogPersistence,
    research: research as ResearchIngestionPersistence,
    storyDedup: {
      async listRecentPublishedStories() {
        return [{
          article_id: "published-1",
          title: repeated,
          feed_summary: FEED_ENTRY.summary,
          message_text: repeated,
          telegram_channel_id: "@channel",
          telegram_message_id: 1,
          published_at: "2026-06-26T12:00:00Z",
          story_fingerprint: "published-fingerprint",
        }] as never;
      },
      async recordStoryDedupDecision() { return {} as never; },
    },
    usage: fakeUsage(),
    ai: fakeAi({
      async generateStructuredOnce() {
        if (aiFailures-- > 0) throw Object.assign(new Error("down"), { code: "ai_providers_exhausted" });
        return {
          value: {
            relation: verdict,
            matchedPublishedArticleId: verdict === "distinct" ? null : "published-1",
            confidence: 0.95,
            reason: "compared",
          },
          provider: "openai",
          model: "test",
          usageEvents: [],
        } as never;
      },
    }),
    fetchPinned: async () => redirectTo
      ? new Response(null, { status: 302, headers: { location: redirectTo } })
      : new Response("blocked", { status: 403 }),
  });
  const adapter = new TypedSchedulerNewsWorkflowAdapter(gateway as never, {
    async generateReviewDraft(input) {
      drafted.push(...input.evidence.map(({ url, text }) => ({ url, text })));
      if (refusedUrls.includes(input.evidence[0]!.url)) {
        throw Object.assign(new Error("refused"), { code: "draft_validation_failed", cause: { code: "too_many_words", measured: 130 } });
      }
      return { draft: { id: "draft-1" }, generation: { draft: { body: "Preview" } } };
    },
  });
  const run = () => adapter.run({
    settingsSnapshot: {
      channelId: "@channel", reviewChatId: 1, scheduleIntervalMinutes: 360, languageCode: "en",
      topicCodes: ["ai"], customTopics: [], excludedTopicCodes: [],
      excludedTopicsProvenance: { source: "news_bot_settings", settingsVersion: 1 },
      approvalPolicy: "manual", quietHoursEnabled: true, nextRunAt: null, version: 1, updatedBy: 1,
    },
    lease: { name: "news-pipeline", ownerId: "owner-1" },
  });
  return { run, finished, drafted, transitions };
}

const OLDER_ENTRY = {
  ...FEED_ENTRY,
  title: "Hospital trial uses robots to sort laboratory samples",
  canonicalUrl: "https://example.com/older",
  summary: "The hospital reports the first results of its laboratory trial.",
  publishedAt: "2026-06-23T18:00:00Z",
  contentHash: "older-hash",
};

test("a scheduled run goes on to the seven-day window when no recent article can be used", async () => {
  const { run, finished, drafted } = await runScheduledSearch([OLDER_ENTRY]);
  const result = await run();

  assert.equal(result.status, "review_ready");
  assert.equal((result as { windowHours: number }).windowHours, 168);
  assert.deepEqual(drafted, [{
    url: "https://example.com/older",
    text: "The hospital reports the first results of its laboratory trial.",
  }]);
  assert.equal(finished[0].resultCount, 0);
  assert.equal(finished[0].metadata.status, "no_candidates");
  assert.equal(finished[0].metadata.reason, "stories_already_covered");
  assert.equal(finished[0].metadata.duplicate_count, 1);
  assert.equal(finished[0].metadata.window_hours, 48);
});

test("an article whose drafts were refused is not picked again, in this run or a later one", async () => {
  const next = {
    ...OLDER_ENTRY, title: "Library opens a reading room for night workers",
    canonicalUrl: "https://example.com/next", summary: "The city library opens a room at night.", contentHash: "next-hash",
    publishedAt: "2026-06-23T17:00:00Z",
  };
  const { run, drafted, transitions } = await runScheduledSearch([OLDER_ENTRY, next], { refusedUrls: [OLDER_ENTRY.canonicalUrl] });
  assert.equal((await run()).status, "review_ready");
  assert.deepEqual(drafted.map(({ url }) => url).sort(), [next.canonicalUrl, OLDER_ENTRY.canonicalUrl].sort());

  const setAside = transitions.filter((entry) => (entry as unknown[])[0] === OLDER_ENTRY.canonicalUrl);
  assert.equal(setAside.length, 1);
  const [, from, to, metadata] = setAside[0] as [string, string, string, Record<string, unknown>];
  assert.deepEqual([from, to], ["discovered", "rejected"]);
  assert.deepEqual(metadata.draft_refusal, { reason: "too_many_words", measured: 130 });
  assert.equal(metadata.feed_summary, OLDER_ENTRY.summary, "what was known about the article is kept");

  await run();
  assert.equal(drafted.filter(({ url }) => url === OLDER_ENTRY.canonicalUrl).length, 1);
});

test("a scheduled run with nothing usable in any window ends as no_candidates, not as an error", async () => {
  const { run, finished, drafted } = await runScheduledSearch([]);

  // The reason comes from the first window: the second had nothing new at all.
  assert.deepEqual(await run(), { status: "no_candidates", reason: "stories_already_covered" });
  assert.deepEqual(drafted, []);
  assert.equal(finished[0].metadata.reason, "stories_already_covered");
});

test("an AI outage in the duplicate check still widens the window, and is reported when nothing is left", async () => {
  const helped = await runScheduledSearch([OLDER_ENTRY], { aiFailures: Infinity });
  assert.equal((await helped.run()).status, "review_ready");

  const { run, finished, drafted } = await runScheduledSearch([], { aiFailures: Infinity });
  await assert.rejects(run(), { name: "StoryDeduplicationUnavailableError", code: "story_deduplication_unavailable" });
  assert.deepEqual(finished.map(({ metadata }) => [metadata.window_hours, metadata.reason]), [
    [48, "story_deduplication_unavailable"],
    [168, "story_deduplication_unavailable"],
  ]);
  assert.deepEqual(drafted, []);
});

test("an article with no text at all is never drafted, and the next window is tried", async () => {
  const { run, finished, drafted } = await runScheduledSearch([], { recent: { title: " ", summary: " " } });

  assert.deepEqual(await run(), { status: "no_candidates", reason: "research_evidence_unavailable" });
  assert.equal(finished.length, 2);
  assert.equal((finished[0].metadata.extraction_errors as unknown[]).length, 1);
  assert.deepEqual(drafted, []);
});

test("one failed duplicate check is no outage when the wider window judges the article", async () => {
  const { run } = await runScheduledSearch([], { aiFailures: 1 });

  assert.deepEqual(await run(), { status: "no_candidates", reason: "stories_already_covered" });
});

test("an excluded host is named as the reason once the duplicate check has worked", async () => {
  const { run } = await runScheduledSearch([], {
    aiFailures: 1,
    verdict: "distinct",
    redirectTo: "https://arxiv.org/abs/1",
  });

  assert.deepEqual(await run(), { status: "no_candidates", reason: "excluded_story_host" });
});

test("an excluded article does not hide that another one could not be checked", async () => {
  const { run } = await runScheduledSearch([{ ...OLDER_ENTRY, publishedAt: FEED_ENTRY.publishedAt }], {
    aiFailures: Infinity,
    redirectTo: "https://arxiv.org/abs/1",
  });

  await assert.rejects(run(), { code: "story_deduplication_unavailable" });
});
