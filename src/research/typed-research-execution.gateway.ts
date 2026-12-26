import { randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";

import { newsSettingsSnapshot, normalizeNewsSettings } from "../settings/domain/news-settings.js";
import { recordAiUsageEvents } from "../telemetry/ai-usage.adapters.js";

import type { AiProviderResult } from "../ai/ai-provider.contracts.js";
import type { FallbackAiProvider } from "../ai/ai-provider-composition.js";
import { AI_PROVIDER } from "../ai/ai-provider.tokens.js";
import type { CatalogPersistence, SourceWithTopics } from "../catalog/catalog-persistence.js";
import { CATALOG_PERSISTENCE } from "../catalog/catalog-persistence.tokens.js";
import type { StoryDeduplicationPersistence } from "../story-deduplication/story-deduplication.contracts.js";
import { STORY_DEDUPLICATION_PERSISTENCE } from "../story-deduplication/story-deduplication.tokens.js";
import type { UsageReportingPersistence } from "../usage/usage-persistence.contracts.js";
import { USAGE_REPORTING_PERSISTENCE } from "../usage/usage-persistence.tokens.js";
import type { DraftRefusal } from "../editorial/draft-refusal.js";
import type { ArticleRow, ResearchIngestionPersistence } from "./research-persistence.contracts.js";
import { RESEARCH_INGESTION_PERSISTENCE } from "./research-persistence.tokens.js";
import {
  EvidenceCurationService,
  SEMANTIC_ATTEMPT_CEILING,
} from "./curation/evidence-curation.engine.js";
import {
  BlockedArticleMemory,
  checkSelectedEvidence,
  classifyRanked,
  policyAudit,
  ScreeningBudget,
  screenTitles,
  type PolicyAudit,
} from "./excluded-topic-policy.js";
import {
  EXCLUDED_TOPIC_POLICY_PROMPT_VERSION,
  excludedTopicDefinitions,
} from "../settings/domain/excluded-topic-classification.js";
import { assertPublicHttpUrl, canonicalizeUrl, hashText } from "./public-url.js";
import { withRegisteredSchema } from "./research-ai-adapter.js";
import { SOURCE_ACQUISITION } from "./source-acquisition.tokens.js";
import type { ArticleContentPort } from "./content/article-content.contracts.js";
import { ARTICLE_CONTENT_PORT } from "./content/article-content.tokens.js";
import type { SourceAcquisition } from "./source-acquisition.contracts.js";
import type {
  ResearchExecutionCandidate,
  ResearchExecutionGateway,
  ResearchExecutionRequest,
  ResearchExecutionSource,
  RunResearchResult,
} from "./research-gateway.contracts.js";

const HOUR_MS = 60 * 60 * 1000;
const FEED_CONCURRENCY = 8;
const MAX_ENTRIES_PER_FEED = 40;
const MAX_PERSISTED_CANDIDATES = 80;
const STORY_HISTORY_DAYS = 14;
/**
 * Below this, a retrieval result is treated as a summary rather than an
 * article, and the free HTML extractor is given a chance to do better.
 *
 * Not a guess: Exa's compact verbosity returned exactly 1000 characters on two
 * separate live runs, while the extractor returned 12,579 from a comparable
 * page. The threshold sits above the first and far below the second.
 */
const THIN_ARTICLE_CHARACTERS = 1_500;
const MAX_STORY_HISTORY = 100;
// The paid-call ceiling, imported rather than restated. It was a separate
// literal here, which is why raising either copy alone silently did nothing.
const MAX_SEMANTIC_STORY_AI_CALLS = SEMANTIC_ATTEMPT_CEILING;

/**
 * Usage events arrive here typed as whatever each step declares (`unknown[]`,
 * `RecordAiUsageInput[]`), while all of them are the providers' own usage
 * events. The recorder reads them field by field, so this is the one cast.
 */
function recordProviderUsage(
  repository: Parameters<typeof recordAiUsageEvents>[0],
  usageEvents: readonly unknown[] | null | undefined,
  context: Parameters<typeof recordAiUsageEvents>[2],
): ReturnType<typeof recordAiUsageEvents> {
  return recordAiUsageEvents(
    repository,
    usageEvents as Parameters<typeof recordAiUsageEvents>[1],
    context,
  );
}

export class NoResearchCandidatesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoResearchCandidatesError";
  }
}

type NoUsableEvidenceReason =
  | "excluded_story_host"
  | "excluded_topic_policy"
  | "excluded_topic_check_unavailable"
  | "stories_already_covered"
  | "story_deduplication_unavailable"
  | "research_evidence_unavailable";

/**
 * Articles were found, but none of them could become a post.
 *
 * It is an empty tier, so callers widen the window on it. The code tells it
 * apart from a tier that found nothing.
 */
class NoUsableEvidenceError extends NoResearchCandidatesError {
  constructor(message: string, readonly code: NoUsableEvidenceReason) {
    super(message);
  }
}

function safeResearchErrorCode(error: unknown, fallback = "candidate_curation_failed"): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[a-z][a-z_]{0,63}$/.test(code)
    ? code
    : fallback;
}

// ---------------------------------------------------------------------------
// Pure helpers ported verbatim from src/research.js. Kept as free functions
// (not private methods) so they stay independently testable and so this file
// has no runtime dependency on the legacy module it replaces.
// ---------------------------------------------------------------------------

function keywordScore(candidate: { title: string; summary: string }, keywords: string[]): number {
  if (!keywords.length) return 0;
  const haystack = `${candidate.title} ${candidate.summary}`.toLowerCase();
  const matches = keywords.filter((keyword) => haystack.includes(keyword.toLowerCase())).length;
  return Math.min(20, matches * 5);
}

function sourceHostname(source: ResearchExecutionSource): string | null {
  for (const value of [source.homepage_url, source.feed_url]) {
    try {
      if (value) return new URL(value).hostname.toLowerCase();
    } catch {
      // Invalid source URLs are rejected by the source registry.
    }
  }
  return null;
}

function webSourceForUrl(value: string): ResearchExecutionSource {
  const url = new URL(value);
  const hostname = url.hostname.toLowerCase();
  return {
    id: null,
    name: hostname.replace(/^www\./, ""),
    homepage_url: url.origin,
    feed_url: null,
    source_type: "website",
    reliability_score: 80,
    is_primary: false,
  };
}

type NormalizedNewsSettings = ReturnType<typeof normalizeNewsSettings>;

function sourceMatchesSettings(source: SourceWithTopics, settings: NormalizedNewsSettings | null): boolean {
  if (!settings) return true;
  const sourceTopicCodes = source.topic_codes;
  if (Array.isArray(sourceTopicCodes) && sourceTopicCodes.some((code) => settings.topicCodes.includes(code))) {
    return true;
  }
  const discoveredTopics = (source.discovery_metadata as { custom_topics?: unknown } | null)?.custom_topics;
  if (Array.isArray(discoveredTopics) && settings.customTopics.length) {
    const selected = new Set(settings.customTopics.map((topic) => topic.trim().toLowerCase()));
    if (discoveredTopics.some((topic) => selected.has(String(topic).trim().toLowerCase()))) {
      return true;
    }
  }
  if (Array.isArray(sourceTopicCodes) && sourceTopicCodes.length) return false;
  // Existing static RSS/API sources are AI-specific. Untagged sources are
  // therefore eligible only when AI is one of the selected subjects.
  return settings.topicCodes.includes("ai");
}

function sourceUsesHost(source: SourceWithTopics, expectedHost: string): boolean {
  try {
    return new URL(source.feed_url ?? "").hostname.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

function newestFeedEntries<T extends { publishedAt: string | null }>(entries: T[], limit = MAX_ENTRIES_PER_FEED): T[] {
  return [...entries]
    .sort((left, right) => (Date.parse(right.publishedAt ?? "") || 0) - (Date.parse(left.publishedAt ?? "") || 0))
    .slice(0, limit);
}

type SettledResult<T> = { status: "fulfilled"; value: T } | { status: "rejected"; reason: unknown };

async function mapSettledWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  operation: (item: T, index: number) => Promise<R>,
): Promise<SettledResult<R>[]> {
  const results: SettledResult<R>[] = new Array(items.length);
  let nextIndex = 0;
  const worker = async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        results[index] = { status: "fulfilled", value: await operation(items[index], index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, worker));
  return results;
}

export function matchPrimarySource(url: string, sources: ResearchExecutionSource[]): ResearchExecutionSource | undefined {
  const hostname = new URL(url).hostname.toLowerCase();
  return sources.find((source) => {
    const sourceHost = sourceHostname(source);
    return sourceHost && (hostname === sourceHost || hostname.endsWith(`.${sourceHost}`));
  });
}

export function scoreCandidate(
  candidate: { title: string; summary: string; publishedAt: string | null; discoveryKind?: string; searchRank?: number | null },
  source: ResearchExecutionSource,
  { now = new Date(), keywords = [] as string[] } = {},
): number {
  const reliability = source.reliability_score ?? 50;
  const publishedAt = candidate.publishedAt ? new Date(candidate.publishedAt) : null;
  const ageHours = publishedAt && !Number.isNaN(publishedAt.valueOf())
    ? Math.max(0, (now.valueOf() - publishedAt.valueOf()) / HOUR_MS)
    : 72;
  const recency = Math.max(0, 30 - Math.min(30, ageHours * 0.625));
  const primary = source.is_primary ? 30 : 0;
  const discovery = candidate.discoveryKind === "reddit"
    ? 5
    : candidate.discoveryKind?.endsWith("_web_search")
      ? Math.max(20, 40 - (candidate.searchRank ?? 0) * 4)
      : 0;
  return Number((reliability * 0.2 + recency + primary + keywordScore(candidate, keywords) + discovery).toFixed(3));
}

type ScorableCandidate = ResearchExecutionCandidate & {
  source: ResearchExecutionSource;
  score?: number;
};

/**
 * Hosts that never supply a story, however they were found.
 *
 * Disabling the arXiv feeds in the database is not enough: feed discovery can
 * add a new one and web search can return a paper directly. This only decides
 * what the channel writes about; a paper may still back up a fact.
 */
const EXCLUDED_STORY_HOSTS = ["arxiv.org"];

function isExcludedStoryHost(canonicalUrl: string): boolean {
  try {
    // A fully qualified name may end in a dot and still reach the same host.
    const host = new URL(canonicalUrl).hostname.toLowerCase().replace(/\.+$/, "");
    return EXCLUDED_STORY_HOSTS.some((excluded) => host === excluded || host.endsWith(`.${excluded}`));
  } catch {
    return false;
  }
}

export function rankCandidates(
  candidates: ScorableCandidate[],
  { now = new Date(), keywords = [] as string[], windowHours = 48 } = {},
): ScorableCandidate[] {
  const cutoff = now.valueOf() - windowHours * HOUR_MS;
  const unique = new Map<string, ScorableCandidate>();
  for (const candidate of candidates) {
    if (isExcludedStoryHost(candidate.canonicalUrl)) continue;
    const publishedAt = candidate.publishedAt ? new Date(candidate.publishedAt).valueOf() : Number.NaN;
    if (!Number.isNaN(publishedAt) && publishedAt < cutoff) continue;
    const existing = unique.get(candidate.canonicalUrl);
    const scored = { ...candidate, score: scoreCandidate(candidate, candidate.source, { now, keywords }) };
    if (!existing || (scored.score ?? 0) > (existing.score ?? 0)) {
      unique.set(candidate.canonicalUrl, scored);
    }
  }
  return [...unique.values()].sort(
    (left, right) =>
      (right.score ?? 0) - (left.score ?? 0)
      || (right.publishedAt ?? "").localeCompare(left.publishedAt ?? "")
      || left.canonicalUrl.localeCompare(right.canonicalUrl),
  );
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return Boolean(value && typeof value === "object" && "aborted" in value);
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("Research run aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal && isAbortSignal(signal) && signal.aborted) throw abortReason(signal);
}

// ---------------------------------------------------------------------------
// Gateway
// ---------------------------------------------------------------------------

@Injectable()
export class TypedResearchExecutionGateway implements ResearchExecutionGateway {
  private readonly blockedArticles = new BlockedArticleMemory();

  constructor(
    @Inject(SOURCE_ACQUISITION) private readonly acquisition: SourceAcquisition,
    // Explicit token rather than relying on emitted `design:paramtypes`:
    // tsc emits decorator metadata but tsx does not, so a bare class
    // parameter resolves in the compiled build and fails under the test
    // runner. An explicit token behaves identically in both.
    @Inject(EvidenceCurationService) private readonly curation: EvidenceCurationService,
    @Inject(AI_PROVIDER) private readonly ai: FallbackAiProvider,
    @Inject(CATALOG_PERSISTENCE) private readonly catalog: CatalogPersistence,
    @Inject(RESEARCH_INGESTION_PERSISTENCE) private readonly research: ResearchIngestionPersistence,
    @Inject(STORY_DEDUPLICATION_PERSISTENCE) private readonly storyDedup: StoryDeduplicationPersistence,
    @Inject(USAGE_REPORTING_PERSISTENCE) private readonly usage: UsageReportingPersistence,
    @Optional() private readonly now: () => Date = () => new Date(),
    @Optional() private readonly log: Pick<Console, "info" | "warn"> = console,
    // Last on purpose. Every existing call site passes these positionally, and
    // inserting ahead of them silently rebinds `now` to a content port -- which
    // is exactly what happened on the first attempt, caught by the type
    // checker rather than at runtime.
    //
    // Absent, the gateway behaves exactly as it did before, which is what lets
    // this ship before it is switched on anywhere.
    @Optional()
    @Inject(ARTICLE_CONTENT_PORT)
    private readonly articleContent: ArticleContentPort | null = null,
  ) {}

  async execute(request: ResearchExecutionRequest, signal?: AbortSignal): Promise<RunResearchResult> {
    throwIfAborted(signal);

    const { query, keywords = [], windowHours = 48, newsSettings } = request.input;
    const normalizedSettings = newsSettings ? normalizeNewsSettings(newsSettings) : null;
    const settingsSnapshot = normalizedSettings ? newsSettingsSnapshot(normalizedSettings) : null;
    const excludedTopicCodes = normalizedSettings?.excludedTopicCodes ?? [];
    const channelId = normalizedSettings?.channelId ? String(normalizedSettings.channelId) : null;

    const run = await this.research.startSearchRun({
      query,
      metadata: { keywords, window_hours: windowHours, news_settings: settingsSnapshot },
    });
    let terminalRunRecorded = false;
    let curationTraceId: string | null = null;
    const usageRepository = { recordAiUsage: (input: unknown) => this.usage.recordAiUsage(input as never) };

    try {
      const excludedTopicAudits: PolicyAudit[] = [];
      const screeningBudget = new ScreeningBudget();
      // Articles were ranked, and screening left none of them.
      let screeningLeftNothing = false;
      // The same, but because the AI did not answer.
      let screeningUnavailable = false;
      // Articles were ranked, and earlier runs had used or rejected all of them.
      let nothingNew = false;
      // A further search is pointless when nothing it finds could be checked,
      // and paid search is not a way to replace articles that were already used.
      let searchFurther = true;

      const recordExcludedTopicPolicy = async (
        audit: PolicyAudit,
        usageEvents: unknown[],
        articleId: string | null = null,
      ): Promise<void> => {
        excludedTopicAudits.push(audit);
        await recordProviderUsage(usageRepository, usageEvents, {
          channelId: channelId,
          searchRunId: run.id,
          articleId,
        } as never);
        if (audit.blockedCount > 0 || audit.semanticClassifiedCount > 0 || audit.unclassifiedCount > 0) {
          try {
            this.log.info?.(JSON.stringify({ event: "excluded_topic_policy", ...audit }));
          } catch {
            // Observability is best-effort and must not alter policy decisions.
          }
        }
      };

      // Every article found so far that no title check refused.
      let candidates: ScorableCandidate[] = [];
      /**
       * Adds what a stage found and returns what may go on, ranked.
       *
       * With an exclusion on, the free title check sees everything and a model
       * is asked only about the best-ranked articles. It takes publishers in
       * turn, as curation does, so that one busy feed cannot use up the limit.
       * An article already used or rejected by an earlier run is left out
       * first: it could not be chosen, and would only spend the limit.
       */
      const rankFound = async (found: ScorableCandidate[], stage: string): Promise<ScorableCandidate[]> => {
        const ranking = { now: this.now(), keywords, windowHours };
        if (!excludedTopicCodes.length) {
          candidates = [...candidates, ...found];
          return rankCandidates(candidates, ranking);
        }
        const titles = screenTitles(found, excludedTopicCodes);
        candidates = [...candidates, ...titles.passed];
        const fresh = rankCandidates(titles.passed, ranking);
        const processed = new Set(
          fresh.length ? await this.research.listProcessedArticleUrls(fresh.map(({ canonicalUrl }) => canonicalUrl)) : [],
        );
        const available = fresh.filter(({ canonicalUrl }) => !processed.has(canonicalUrl));
        const undecided = available.filter((candidate) => !this.blockedArticles.has(candidate, excludedTopicCodes));
        const screened = await classifyRanked(
          this.curation.rankDeterministicFallback(undecided as never) as unknown as ScorableCandidate[],
          { excludedTopicCodes, ai: this.ai, budget: screeningBudget, memory: this.blockedArticles, signal },
        );
        await recordExcludedTopicPolicy(
          policyAudit(stage, excludedTopicCodes, {
            inputCount: found.length,
            eligibleCount: screened.allowed.length,
            deterministicBlockedCount: titles.blocked.length,
            semanticBlockedCount: screened.blocked.length,
            rememberedBlockedCount: available.length - undecided.length,
            unclassifiedCount: screened.unclassifiedCount,
            requestCount: screened.requestCount,
            stopReason: screened.stopReason,
            usageEventCount: screened.usageEvents.length,
            providers: screened.providers,
          }),
          screened.usageEvents,
        );
        throwIfAborted(signal);
        const allowed = new Set(screened.allowed);
        if (available.length && !allowed.size) screeningLeftNothing = true;
        if (screened.unavailable) screeningUnavailable = true;
        nothingNew = fresh.length > 0 && !available.length;
        searchFurther = !nothingNew && !screened.unavailable && screened.stopReason === "all_classified" && !screeningBudget.exhaustedBy();
        return available.filter((candidate) => allowed.has(candidate));
      };

      const excludedTopicPolicySummary = () => {
        const enabledAudits = excludedTopicAudits;
        const acquisitionAudits = enabledAudits.filter((audit) => audit.stage !== "selected_evidence");
        const evidenceAudits = enabledAudits.filter((audit) => audit.stage === "selected_evidence");
        const providers = new Map<string, unknown>();
        for (const audit of enabledAudits) {
          for (const provider of audit.providers) {
            providers.set(`${provider.provider}\u0000${provider.model}`, provider);
          }
        }
        const sum = (audits: PolicyAudit[], field: keyof PolicyAudit) =>
          audits.reduce((total, audit) => total + Number(audit[field] ?? 0), 0);
        return {
          enabled: excludedTopicCodes.length > 0,
          policy_codes: [...excludedTopicCodes],
          prompt_version: EXCLUDED_TOPIC_POLICY_PROMPT_VERSION,
          input_count: sum(acquisitionAudits, "inputCount"),
          eligible_count: sum(acquisitionAudits, "eligibleCount"),
          blocked_count: sum(acquisitionAudits, "blockedCount"),
          deterministic_blocked_count: sum(acquisitionAudits, "deterministicBlockedCount"),
          semantic_classified_count: sum(acquisitionAudits, "semanticClassifiedCount"),
          remembered_blocked_count: sum(acquisitionAudits, "rememberedBlockedCount"),
          unclassified_count: sum(acquisitionAudits, "unclassifiedCount"),
          screening_request_count: sum(acquisitionAudits, "requestCount"),
          evidence_checked_count: sum(evidenceAudits, "inputCount"),
          evidence_blocked_count: sum(evidenceAudits, "blockedCount"),
          usage_event_count: sum(enabledAudits, "usageEventCount"),
          providers: [...providers.values()],
          stages: enabledAudits.map((audit) => ({
            stage: audit.stage,
            input_count: audit.inputCount,
            eligible_count: audit.eligibleCount,
            blocked_count: audit.blockedCount,
            deterministic_blocked_count: audit.deterministicBlockedCount,
            semantic_classified_count: audit.semanticClassifiedCount,
            semantic_blocked_count: audit.semanticBlockedCount,
            remembered_blocked_count: audit.rememberedBlockedCount,
            unclassified_count: audit.unclassifiedCount,
            stop_reason: audit.stopReason,
            prompt_version: audit.promptVersion,
            providers: audit.providers,
            usage_event_count: audit.usageEventCount,
          })),
        };
      };

      const finishPolicyFilteredSearchRun = async (
        terminalStage: string,
        reason: NoUsableEvidenceReason = "excluded_topic_policy",
      ) => {
        throwIfAborted(signal);
        await this.research.finishSearchRun(run.id, {
          resultCount: 0,
          metadata: {
            status: "no_candidates",
            reason,
            terminal_stage: terminalStage,
            excluded_topic_policy: excludedTopicPolicySummary(),
            news_settings: settingsSnapshot,
          },
        });
        terminalRunRecorded = true;
      };

      const sources = await this.catalog.listEnabledSources();
      const primarySources = sources.filter((source) => source.is_primary) as unknown as ResearchExecutionSource[];
      const rssSources = sources.filter((source) => source.source_type === "rss" && sourceMatchesSettings(source, normalizedSettings));
      const redditSources = sources.filter(
        (source) =>
          !source.is_primary
          && sourceMatchesSettings(source, normalizedSettings)
          && source.source_type === "api"
          && source.feed_url
          && new URL(source.feed_url).hostname.endsWith("reddit.com"),
      );
      const gdeltSources = sources.filter(
        (source) =>
          !source.is_primary
          && (sourceMatchesSettings(source, normalizedSettings) || Boolean(normalizedSettings?.customTopics.length))
          && source.source_type === "api"
          && source.feed_url
          && sourceUsesHost(source, "api.gdeltproject.org"),
      );

      if (!rssSources.length && !gdeltSources.length && !this.ai.names.length) {
        throw new Error("No enabled news discovery sources are configured");
      }

      throwIfAborted(signal);

      const settled = await mapSettledWithConcurrency(rssSources, FEED_CONCURRENCY, async (source) => {
        const entries = await this.acquisition.fetchSource({ sourceId: source.id, sourceType: "rss", feedUrl: source.feed_url! });
        return newestFeedEntries(entries as Array<{ publishedAt: string | null }>).map((entry) => ({
          ...(entry as object),
          source,
          publisher: source.name,
          discoveryKind: source.is_primary ? "primary_feed" : "rss_feed",
        })) as unknown as ScorableCandidate[];
      });
      const directCandidates = settled.flatMap((result) => (result.status === "fulfilled" ? result.value : []));

      const redditSettled = await Promise.allSettled(
        redditSources.map(async (source) => {
          const entries = await this.acquisition.fetchSource({ sourceId: source.id, sourceType: "reddit", feedUrl: source.feed_url! });
          return entries.flatMap((entry) => {
            const canonicalUrl = (entry as { canonicalUrl: string }).canonicalUrl;
            const primarySource = matchPrimarySource(canonicalUrl, primarySources);
            return [{ ...(entry as object), source: primarySource ?? source, unverified: !primarySource }] as unknown as ScorableCandidate[];
          });
        }),
      );

      const gdeltSettled = await mapSettledWithConcurrency(gdeltSources, 1, async (source) => {
        const entries = await this.acquisition.fetchSource({
          sourceId: source.id,
          sourceType: "gdelt",
          feedUrl: source.feed_url!,
          topicCodes: normalizedSettings ? [...normalizedSettings.topicCodes] : ["ai"],
          customTopics: normalizedSettings ? [...normalizedSettings.customTopics] : [],
          windowHours,
        });
        return entries.map((entry) => {
          const canonicalUrl = (entry as { canonicalUrl: string }).canonicalUrl;
          const approvedSource = matchPrimarySource(canonicalUrl, primarySources);
          const discoveredSource = approvedSource ?? webSourceForUrl(canonicalUrl);
          return {
            ...(entry as object),
            source: discoveredSource,
            publisher: (entry as { publisher?: string }).publisher ?? discoveredSource.name,
            verificationStatus: approvedSource ? "primary_source" : "web_source",
          } as unknown as ScorableCandidate;
        });
      });

      const foundCandidates: ScorableCandidate[] = [
        ...directCandidates,
        ...redditSettled.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
        ...gdeltSettled.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
      ];

      const feedErrors: Array<{ source_id: string; error: string }> = [];
      settled.forEach((result, index) => {
        if (result.status === "rejected") {
          feedErrors.push({ source_id: rssSources[index].id, error: (result.reason as { message?: string })?.message ?? String(result.reason) });
        }
      });
      redditSettled.forEach((result, index) => {
        if (result.status === "rejected") {
          feedErrors.push({ source_id: redditSources[index].id, error: (result.reason as { message?: string })?.message ?? String(result.reason) });
        }
      });
      gdeltSettled.forEach((result, index) => {
        if (result.status === "rejected") {
          feedErrors.push({ source_id: gdeltSources[index].id, error: (result.reason as { message?: string })?.message ?? String(result.reason) });
        }
      });
      // Source health (success/failure marking + retry) is already owned by
      // SourceAcquisitionGateway.fetchSource internally — no separate
      // markSourceFetchSuccess/Failure calls are needed here.

      let ranked = await rankFound(foundCandidates, "discovery");

      let sourceDiscovery: Record<string, unknown> | null = null;
      let providerDiscovery: Record<string, unknown> | null = null;

      if (ranked.length === 0 && searchFurther) {
        throwIfAborted(signal);
        const discovery = await this.acquisition.discoverFeeds({
          newsSettings: normalizedSettings
            ? { channelId, languageCode: normalizedSettings.languageCode, topicCodes: [...normalizedSettings.topicCodes], customTopics: [...normalizedSettings.customTopics] }
            : { languageCode: "en", topicCodes: ["ai"], customTopics: [] },
          searchRunId: run.id,
        });
        sourceDiscovery = discovery as unknown as Record<string, unknown>;
        const discoveredCandidates = discovery.sources.flatMap(({ source, entries }) =>
          newestFeedEntries(entries).map((entry) => ({
            ...entry,
            source,
            publisher: (source as { name?: string }).name,
            discoveryKind: "discovered_rss_feed",
          })) as unknown as ScorableCandidate[],
        );
        ranked = await rankFound(discoveredCandidates, "discovered_feed");
      }

      if (ranked.length === 0 && searchFurther) {
        throwIfAborted(signal);
        let providerCandidates: ScorableCandidate[] = [];
        try {
          const providerRequest: Record<string, unknown> = { query, windowHours, limit: 8 };
          if (normalizedSettings) {
            providerRequest.languageCode = normalizedSettings.languageCode;
            providerRequest.topicCodes = [...normalizedSettings.topicCodes];
            providerRequest.customTopics = [...normalizedSettings.customTopics];
            if (excludedTopicCodes.length) {
              providerRequest.excludedTopics = excludedTopicDefinitions(excludedTopicCodes);
            }
          }
          const searchResult = (await this.ai.searchNews({ ...providerRequest, signal })) as AiProviderResult & {
            items: Array<{ url: string; title: string; summary: string; author?: string | null; publishedAt?: string | null }>;
            provider: string;
          };
          providerDiscovery = searchResult;
          // Unlike discoverFeeds (called via SourceAcquisitionGateway, which
          // records usage internally), this calls the raw AI provider
          // directly — SourceAcquisitionGateway.searchNews is deliberately
          // bypassed (see module design notes), so nothing else records this
          // call's usage. Must record it here, matching research.js's own
          // explicit recordAiUsageEvents call after discoveryProvider.searchNews.
          await recordProviderUsage(usageRepository, searchResult.usageEvents, {
            channelId,
            searchRunId: run.id,
          } as never);
          const seenWebPublishers = new Set<string>();
          providerCandidates = searchResult.items.flatMap((item, searchRank) => {
            let canonicalUrl: string;
            let source: ResearchExecutionSource;
            try {
              canonicalUrl = canonicalizeUrl(assertPublicHttpUrl(item.url).toString());
              source = matchPrimarySource(canonicalUrl, primarySources) ?? webSourceForUrl(canonicalUrl);
              const publisherHost = new URL(canonicalUrl).hostname.replace(/^www\./, "");
              if (!source.is_primary && seenWebPublishers.has(publisherHost)) return [];
              if (!source.is_primary) seenWebPublishers.add(publisherHost);
            } catch {
              return [];
            }
            const publishedAt = item.publishedAt ? new Date(item.publishedAt) : null;
            return [
              {
                title: item.title,
                canonicalUrl,
                author: item.author ?? null,
                publishedAt: publishedAt && !Number.isNaN(publishedAt.valueOf()) ? publishedAt.toISOString() : null,
                summary: item.summary,
                contentHash: hashText([canonicalUrl, item.title, item.summary].join("\n")),
                source,
                publisher: source.is_primary ? source.name : new URL(canonicalUrl).hostname.replace(/^www\./, ""),
                verificationStatus: source.is_primary ? "primary_source" : "web_source",
                searchRank,
                discoveryKind: `${searchResult.provider}_web_search`,
                languageCode: normalizedSettings?.languageCode ?? null,
              } as unknown as ScorableCandidate,
            ];
          });
        } catch (error) {
          providerDiscovery = { error: (error as { code?: string })?.code ?? "provider_search_failed" };
        }
        // Outside the catch: a database failure here is not a failed search.
        ranked = await rankFound(providerCandidates, "provider_search");
      }

      let candidateCuration: Record<string, unknown> | null = null;
      if (ranked.length) {
        throwIfAborted(signal);
        curationTraceId = randomUUID();
        try {
          const result = await this.curation.curateNewsCandidates(
            ranked as never,
            normalizedSettings ? { ...normalizedSettings, topicCodes: [...normalizedSettings.topicCodes], customTopics: [...normalizedSettings.customTopics] } : { languageCode: "en", topicCodes: ["ai"], customTopics: [] },
            undefined,
            undefined,
            curationTraceId,
          );
          if (result.consideredCount === 0) {
            throw Object.assign(new Error("Curation provider is not configured"), { code: "curation_not_configured" });
          }
          candidateCuration = { ...result, outcome: "ai_ranked", traceId: curationTraceId };
          await recordProviderUsage(usageRepository, result.usageEvents, {
            channelId: channelId,
            searchRunId: run.id,
          } as never);
          ranked = result.candidates as unknown as ScorableCandidate[];
          try {
            this.log.info?.(JSON.stringify({
              event: "feed_candidate_curation_outcome",
              outcome: "ai_ranked",
              trace_id: curationTraceId,
              search_run_id: run.id,
              provider: result.provider,
              model: result.model,
              considered_count: result.consideredCount,
              ranked_count: result.rankedCount ?? 0,
            }));
          } catch {
            // Observability is best-effort and must not alter curation.
          }
        } catch (error) {
          await recordProviderUsage(usageRepository, (error as { usageEvents?: unknown[] })?.usageEvents, {
            channelId: channelId,
            searchRunId: run.id,
          } as never);
          const errorCode = safeResearchErrorCode(error);
          // This is the trace supplied to the provider composition, not a
          // provider-controlled value from the thrown error.
          const traceId = curationTraceId;
          ranked = this.curation.rankDeterministicFallback(ranked as never) as unknown as ScorableCandidate[];
          candidateCuration = {
            outcome: "deterministic_baseline",
            traceId,
            consideredCount: Math.min(40, ranked.length),
            rankedCount: 0,
            error: errorCode,
            errorCauses: error instanceof AggregateError
              ? [...new Set(error.errors.map((cause) => safeResearchErrorCode(cause)))].slice(0, 5)
              : [],
          };
          try {
            this.log.warn?.(JSON.stringify({
              event: "feed_candidate_curation_outcome",
              outcome: "deterministic_baseline",
              trace_id: traceId,
              search_run_id: run.id,
              error_code: errorCode,
              error_causes: candidateCuration.errorCauses,
              considered_count: Math.min(40, ranked.length),
            }));
          } catch {
            // Observability is best-effort and must not alter fallback.
          }
        }
      }

      if (!ranked.length) {
        const policySummary = excludedTopicPolicySummary();
        const everyTitleRefused =
          policySummary.input_count > 0
          && policySummary.blocked_count === policySummary.input_count;
        if (everyTitleRefused || screeningLeftNothing) {
          const reason = screeningUnavailable ? "excluded_topic_check_unavailable" : "excluded_topic_policy";
          await finishPolicyFilteredSearchRun("acquisition", reason);
          throw new NoUsableEvidenceError("No recent news candidates remained after excluded-topic policy", reason);
        } else if (candidates.some((candidate) => isExcludedStoryHost(candidate.canonicalUrl))) {
          await finishPolicyFilteredSearchRun("acquisition", "excluded_story_host");
          throw new NoResearchCandidatesError("Only excluded hosts were found among the recent news");
        }
        if (nothingNew) {
          throw new NoResearchCandidatesError("No new news articles were found");
        }
        throw new NoResearchCandidatesError(
          policySummary.blocked_count > 0
            ? "No recent news candidates remained after excluded-topic policy"
            : "No recent news candidates were found",
        );
      }

      throwIfAborted(signal);

      const articles: Array<ScorableCandidate & { article: ResearchExecutionCandidate["article"]; verificationStatus: string }> = [];
      for (const candidate of ranked.slice(0, MAX_PERSISTED_CANDIDATES)) {
        const verificationStatus =
          candidate.verificationStatus
          ?? (candidate.unverified ? "unverified_community" : candidate.source.is_primary ? "primary_source" : "web_source");
        const article = await this.research.createOrResumeArticleCandidate({
          source_id: candidate.source.id,
          search_run_id: run.id,
          canonical_url: candidate.canonicalUrl,
          title: candidate.title,
          author: candidate.author,
          published_at: candidate.publishedAt,
          content_hash: candidate.contentHash,
          status: "discovered",
          metadata: {
            feed_summary: candidate.summary,
            research_score: candidate.score ?? null,
            primary_source: candidate.source.is_primary,
            verification_status: verificationStatus,
            publisher: candidate.publisher ?? candidate.source.name,
            search_rank: candidate.searchRank ?? null,
            discovery_kind: candidate.discoveryKind ?? "primary_feed",
            discovery_url: candidate.discoveryUrl ?? null,
          },
        });
        if (!article) continue;
        await this.research.saveRawContent({
          article_id: article.id,
          content: candidate.summary || candidate.title,
          content_type: "text",
          language_code: (candidate as { languageCode?: string | null }).languageCode ?? null,
          extractor: "discovery-summary",
          content_hash: candidate.contentHash,
          metadata: {
            source_url: candidate.canonicalUrl,
            extraction_kind: "discovery_summary",
            discovery_url: candidate.discoveryUrl ?? null,
          },
        });
        articles.push({ ...candidate, verificationStatus, article });
      }

      if (!articles.length) {
        throw new NoResearchCandidatesError("No new news articles were found");
      }

      const extractionErrors: Array<{ article_id: string; source_url: string; error: string }> = [];
      const excludedHostArticleIds = new Set<string>();
      const storyDeduplication = { enabled: true, compared: 0, duplicates: 0, followUps: 0, uncertain: 0, aiCalls: 0 };
      const deduplicationRejectedArticleIds = new Set<string>();
      // Set when the AI could not answer, as opposed to its call budget being used up.
      let deduplicationFailed = false;
      const exclusionRejectedArticleIds = new Set<string>();
      // Set when the AI gave no answer about the full text of an article.
      let evidenceCheckUnavailable = false;
      const outageReason = (): NoUsableEvidenceReason | null =>
        deduplicationFailed
          ? "story_deduplication_unavailable"
          : evidenceCheckUnavailable ? "excluded_topic_check_unavailable" : null;
      const since = new Date(this.now().valueOf() - STORY_HISTORY_DAYS * 24 * HOUR_MS).toISOString();
      const recentPublishedStories = await this.storyDedup.listRecentPublishedStories({
        channelId,
        since,
        limit: MAX_STORY_HISTORY,
      });

      let selected: (ScorableCandidate & { article: ResearchExecutionCandidate["article"]; evidenceText: string; evidenceUrl?: string; evidenceKind?: string }) | null = null;

      const evidenceAllowed = async (candidate: (typeof articles)[number], evidenceText: string): Promise<boolean> => {
        if (!excludedTopicCodes.length) return true;
        const result = await checkSelectedEvidence({ ...candidate, evidenceText }, { excludedTopicCodes, ai: this.ai, signal });
        await recordExcludedTopicPolicy(result.audit, result.usageEvents, candidate.article.id);
        throwIfAborted(signal);
        if (result.eligible.length) return true;
        if (!result.answered) {
          // Not used now, and not rejected: a later run can check it again.
          evidenceCheckUnavailable = true;
          exclusionRejectedArticleIds.add(candidate.article.id);
          return false;
        }
        const rejection = result.blocked[0];
        await this.research.transitionArticle(candidate.article.id, "discovered", "rejected", {
          metadata: {
            ...(candidate.article.metadata ?? {}),
            excluded_topic_policy: {
              stage: "selected_evidence",
              policy_codes: [...excludedTopicCodes],
              prompt_version: EXCLUDED_TOPIC_POLICY_PROMPT_VERSION,
              reason: rejection?.reason ?? "semantic_uncertain",
              policy_code: rejection?.policyCode ?? null,
            },
          },
        });
        exclusionRejectedArticleIds.add(candidate.article.id);
        return false;
      };

      // Deliberately NOT evaluateStoryDuplicateFromPersistence: that method
      // re-fetches recentPublishedStories on every call (once per candidate),
      // where research.js fetches it exactly once per run and reuses it in
      // memory. It also persists decisions under different metadata field
      // names than research.js's finish-metadata expects. Calling the
      // lower-level evaluateStoryDuplicate + our own recordStoryDedupDecision
      // reproduces the legacy shape and query count exactly.
      const semanticBudget = this.curation.createSemanticAttemptBudget(MAX_SEMANTIC_STORY_AI_CALLS);
      const semanticProvider = {
        generateStructured: async (input: Record<string, unknown> & { schemaName: string }) => {
          if (!semanticBudget.tryConsume()) throw new Error("Semantic attempt budget exhausted");
          // The budget travels along so that the adapter does not repeat the
          // request on its own, which would cost more than one attempt.
          return this.ai.generateStructuredOnce({
            ...withRegisteredSchema(input), requestBudget: semanticBudget, signal,
          }) as never;
        },
      };

      for (const candidate of articles) {
        throwIfAborted(signal);
        // One flaky answer must cost one candidate, not the whole run.
        //
        // Deduplication calls generateStructuredOnce -- a single attempt, no
        // retry, no fallback provider -- which is a deliberate choice: this
        // decision is not worth three providers. But the throw travelled all
        // the way out of the candidate loop and failed the job, so a single
        // malformed structured response from one model ended a /news that had
        // other candidates waiting.
        //
        // Observed on 2026-09-06, twice in two minutes:
        //   ai_provider_failed operation=generateStructured provider=gemini
        //   error_code=schema_validation_failed
        //
        // Skipping the candidate is also the safe reading. A deduplication
        // decision that could not be made is not evidence that the story is
        // new, and `uncertain` already means "do not publish this one".
        let storyDecision: Awaited<
          ReturnType<typeof this.curation.evaluateStoryDuplicate>
        >;
        try {
          storyDecision = await this.curation.evaluateStoryDuplicate(
            candidate as never,
            recentPublishedStories,
            semanticBudget.hasRemaining() ? semanticProvider : null,
          );
        } catch (error) {
          throwIfAborted(signal);
          deduplicationFailed = true;
          storyDeduplication.uncertain += 1;
          deduplicationRejectedArticleIds.add(candidate.article.id);
          this.log.warn?.(
            JSON.stringify({
              event: "story_deduplication_unavailable",
              article_id: candidate.article.id,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
          continue;
        }
        if (storyDecision.classifierAttempted) storyDeduplication.aiCalls += 1;
        await recordProviderUsage(usageRepository, storyDecision.usageEvents, {
          channelId,
          searchRunId: run.id,
          articleId: candidate.article.id,
        } as never);
        await this.storyDedup.recordStoryDedupDecision({
          articleId: candidate.article.id,
          storyFingerprint: storyDecision.fingerprint,
          relation: storyDecision.relation,
          duplicateOfArticleId: storyDecision.duplicateOfArticleId,
          confidence: storyDecision.confidence,
          reason: storyDecision.reason,
          decisionSource: storyDecision.decisionSource,
          metadata: {
            comparison_window_days: STORY_HISTORY_DAYS,
            semantic_ai_call_limit: MAX_SEMANTIC_STORY_AI_CALLS,
            shortlist: storyDecision.shortlist,
          },
        });
        storyDeduplication.compared += 1;
        if (storyDecision.relation === "duplicate") {
          storyDeduplication.duplicates += 1;
          deduplicationRejectedArticleIds.add(candidate.article.id);
          await this.research.transitionArticle(candidate.article.id, "discovered", "rejected");
          continue;
        }
        if (storyDecision.relation === "uncertain") {
          if (storyDecision.classifierAttempted) deduplicationFailed = true;
          storyDeduplication.uncertain += 1;
          deduplicationRejectedArticleIds.add(candidate.article.id);
          continue;
        }
        if (storyDecision.relation === "follow_up") storyDeduplication.followUps += 1;

        if (candidate.verificationStatus === "unverified_community") {
          // Two different things share this status, and treating them alike is
          // what made articles thin.
          //
          // reddit.js marks every Reddit discovery unverified, and its page
          // genuinely is a discussion thread -- reading it as an article would
          // be wrong, so those keep the summary.
          //
          // research.js marks anything from a non-primary SOURCE unverified,
          // and its page is an ordinary news article with the full text on it.
          // Reducing that to an RSS description, as if it were a forum post, is
          // how a story arrives at 317 characters pointing at a link.
          //
          // Fetching the page does not make the story verified. The status is
          // unchanged and the caveat still applies: this is more of the same
          // source, not confirmation from another one. It is corroboration
          // that lifts the caveat, and it works far better against full text
          // than against a snippet it cannot form a question from.
          const isCommunityPost = candidate.discoveryKind === "reddit";
          let evidenceText = candidate.summary || candidate.title;
          if (isCommunityPost) {
            // Only to learn where the outbound link leads. The page itself is
            // not read: the post stays an unverified community summary.
            const requested: string[] = [];
            try {
              const { response } = await this.curation.fetchPublicHttp(candidate.canonicalUrl, {
                timeoutMs: 5_000,
                headers: { "user-agent": "telegram-news-agent/0.1" },
                onRequestUrl: (url) => requested.push(url),
              });
              await response.body?.cancel();
            } catch {
              // An unreachable link leaves the post as it would have been.
            }
            if (requested.some(isExcludedStoryHost)) {
              excludedHostArticleIds.add(candidate.article.id);
            }
          }
          if (!isCommunityPost && this.articleContent) {
            try {
              const content = await this.articleContent.fetch(
                candidate.canonicalUrl,
              );
              if (content?.text) evidenceText = content.text;
              if (content?.url && isExcludedStoryHost(content.url)) {
                excludedHostArticleIds.add(candidate.article.id);
              }
            } catch {
              // Retrieval is an improvement, never a gate. A page that cannot
              // be read leaves the candidate exactly as it would have been --
              // thin, but present.
            }
          }
          if (excludedHostArticleIds.has(candidate.article.id)) continue;
          if (!(await evidenceAllowed(candidate, evidenceText))) continue;
          selected = { ...candidate, evidenceText };
          break;
        }

        // Exa first, the HTML extractor second.
        //
        // Going to the source and taking the whole article is the point: the
        // model writes from the full text rather than an RSS description, and
        // a retrieval service reaches pages a plain extractor does not --
        // paywalls, JavaScript shells, bot protection.
        //
        // This is `getContents`, not search. It loads the SAME url the
        // candidate already has, so it adds no source and cannot change the
        // article's verification class. That distinction matters: the search
        // path does add sources, which is why it stays gated to non-primary
        // articles, while this one is safe for every article.
        // `retrievedBy` is carried, not derived later.
        //
        // Both paths used to write the same `extractor` value, so once the
        // text was in the database nothing recorded whether it came from the
        // retrieval service or from the HTML extractor. On a live stage that
        // made "is the full-article path working?" unanswerable -- the only
        // honest answer available was "we cannot tell from here", which is not
        // an answer anyone can act on.
        let extracted:
          | {
              text: string;
              contentHash: string;
              finalUrl: string;
              retrievedBy: "content-service" | "html-extractor";
            }
          | null = null;
        let extractionFailure = "article content unavailable";
        const resolvedUrls: string[] = [];

        if (this.articleContent) {
          try {
            const content = await this.articleContent.fetch(
              candidate.canonicalUrl,
            );
            if (content?.url) resolvedUrls.push(content.url);
            if (content?.text) {
              extracted = {
                text: content.text,
                contentHash: hashText(content.text),
                finalUrl: content.url,
                retrievedBy: "content-service",
              };
            }
            await recordProviderUsage(usageRepository, content?.usageEvents, {
              channelId,
              searchRunId: run.id,
              articleId: candidate.article.id,
            } as never);
          } catch (error) {
            extractionFailure =
              error instanceof Error ? error.message : String(error);
          }
        }

        // The extractor also runs when retrieval came back thin, and the
        // longer text wins.
        //
        // Retrieval was made the primary path so the model would write from
        // the whole article. A live run then had it return 1000 characters of
        // a Guardian piece while this extractor had returned 12,579 from a
        // comparable page the run before -- so "primary" had quietly traded
        // twelve times the article for a paid summary of it, and nothing in
        // the pipeline noticed, because both paths simply produced "text".
        //
        // Preferring the longer result states the actual goal. The extractor
        // is free and local, so running it when retrieval looks short costs
        // nothing worth protecting, and retrieval still wins on the pages it
        // exists for -- paywalls and JavaScript shells, where the extractor
        // returns little or throws.
        if (!extracted || extracted.text.length < THIN_ARTICLE_CHARACTERS) {
          try {
            const fetched = await this.curation.withRetry(
              () => this.curation.fetchArticle(candidate.canonicalUrl, {
                onRequestUrl: (url) => resolvedUrls.push(url),
              }),
              {
                attempts: 3,
                baseDelayMs: 300,
                shouldRetry: () => !resolvedUrls.some(isExcludedStoryHost),
              },
            );
            if (!extracted || fetched.text.length > extracted.text.length) {
              extracted = { ...fetched, retrievedBy: "html-extractor" };
            }
          } catch (error) {
            // The extractor's message is the more useful of the two when both
            // paths fail: it names what the page did, not what a quota said.
            if (!extracted) {
              extractionFailure =
                error instanceof Error ? error.message : String(error);
            }
          }
        }

        // One line per candidate, whichever way it went. `integration-logs`
        // carries nothing about research today, so a failed retrieval is
        // currently indistinguishable from one that never ran.
        console.log(
          JSON.stringify({
            event: "article_content_retrieved",
            retrieved_by: extracted?.retrievedBy ?? "none",
            chars: extracted?.text.length ?? 0,
            content_service_available: Boolean(this.articleContent),
            url: candidate.canonicalUrl,
            ...(extracted ? {} : { error: extractionFailure }),
          }),
        );

        // A harmless-looking link can redirect to an excluded host.
        if (resolvedUrls.some(isExcludedStoryHost)) {
          excludedHostArticleIds.add(candidate.article.id);
          extractionErrors.push({
            article_id: candidate.article.id,
            source_url: candidate.canonicalUrl,
            error: "excluded story host",
          });
          continue;
        }

        if (!extracted) {
          extractionErrors.push({
            article_id: candidate.article.id,
            source_url: candidate.canonicalUrl,
            error: extractionFailure,
          });
          continue;
        }
        await this.research.saveRawContent({
          article_id: candidate.article.id,
          content: extracted.text,
          content_type: "text",
          language_code: null,
          // Names the producer, not just the shape. "primary-html" for text
          // that came from a retrieval service was a true statement about the
          // article and a false one about where the text came from.
          extractor:
            extracted.retrievedBy === "content-service"
              ? candidate.source.is_primary
                ? "primary-content-service"
                : "web-content-service"
              : candidate.source.is_primary
                ? "primary-html"
                : "web-html",
          content_hash: extracted.contentHash,
          metadata: {
            source_url: candidate.canonicalUrl,
            final_url: extracted.finalUrl,
            retrieved_by: extracted.retrievedBy,
            extraction_kind: candidate.source.is_primary ? "primary_article_text" : "web_article_text",
          },
        });
        if (!(await evidenceAllowed(candidate, extracted.text))) continue;
        selected = { ...candidate, evidenceText: extracted.text, evidenceUrl: extracted.finalUrl ?? candidate.canonicalUrl };
        break;
      }

      if (!selected) {
        for (const webSearchFallback of articles) {
          const evidenceText = String(webSearchFallback.summary || webSearchFallback.title).trim();
          if (
            deduplicationRejectedArticleIds.has(webSearchFallback.article.id)
            || exclusionRejectedArticleIds.has(webSearchFallback.article.id)
            || excludedHostArticleIds.has(webSearchFallback.article.id)
            || webSearchFallback.verificationStatus !== "web_source"
            || !evidenceText
          ) continue;
          if (!(await evidenceAllowed(webSearchFallback, evidenceText))) continue;
          selected = { ...webSearchFallback, verificationStatus: "web_search_summary", evidenceText, evidenceKind: "web_search_summary" };
          break;
        }
      }

      if (!selected) {
        for (const feedFallback of articles) {
          const evidenceText = String(feedFallback.summary || feedFallback.title).trim();
          if (
            deduplicationRejectedArticleIds.has(feedFallback.article.id)
            || exclusionRejectedArticleIds.has(feedFallback.article.id)
            || excludedHostArticleIds.has(feedFallback.article.id)
            || !feedFallback.source.is_primary
            || !evidenceText
          ) continue;
          if (!(await evidenceAllowed(feedFallback, evidenceText))) continue;
          selected = { ...feedFallback, evidenceText, evidenceKind: "primary_feed_summary" };
          break;
        }
      }

      if (!selected) {
        const remainingAfterDeduplication = articles.filter((candidate) => !deduplicationRejectedArticleIds.has(candidate.article.id));
        if (
          remainingAfterDeduplication.length > 0
          && remainingAfterDeduplication.every(
            (candidate) =>
              exclusionRejectedArticleIds.has(candidate.article.id)
              || excludedHostArticleIds.has(candidate.article.id),
          )
        ) {
          // An empty tier, not a failure: callers widen the window on this error.
          if (excludedHostArticleIds.size > 0) {
            const reason = outageReason() ?? "excluded_story_host";
            await finishPolicyFilteredSearchRun("selected_evidence", reason);
            throw new NoUsableEvidenceError("Only excluded hosts remained among the ranked news", reason);
          }
          const reason = outageReason() ?? "excluded_topic_policy";
          await finishPolicyFilteredSearchRun("selected_evidence", reason);
          throw new NoUsableEvidenceError("No ranked news evidence remained after excluded-topic policy", reason);
        }
        // The same for a tier whose articles were all duplicates or uncertain.
        // This used to end the whole run, so an older story that could have
        // been published was never looked at. An unreadable page alone does not
        // lead here: its summary or title stands in for the text.
        const allCovered = remainingAfterDeduplication.length === 0;
        const reason: NoUsableEvidenceReason = outageReason()
          ?? (allCovered ? "stories_already_covered" : "research_evidence_unavailable");
        throwIfAborted(signal);
        await this.research.finishSearchRun(run.id, {
          resultCount: 0,
          metadata: {
            status: "no_candidates",
            reason,
            terminal_stage: "selected_evidence",
            keywords,
            window_hours: windowHours,
            feed_errors: feedErrors,
            candidate_curation: candidateCuration,
            article_count: articles.length,
            extraction_errors: extractionErrors,
            duplicate_count: storyDeduplication.duplicates,
            uncertain_count: storyDeduplication.uncertain,
            ...(excludedTopicCodes.length ? { excluded_topic_policy: excludedTopicPolicySummary() } : {}),
            news_settings: settingsSnapshot,
          },
        });
        terminalRunRecorded = true;
        throw new NoUsableEvidenceError(
          allCovered
            ? "Every ranked article repeats, or may repeat, a published story"
            : "No ranked news evidence could be extracted",
          reason,
        );
      }

      throwIfAborted(signal);

      await this.research.finishSearchRun(run.id, {
        resultCount: articles.length,
        metadata: {
          keywords,
          window_hours: windowHours,
          feed_errors: feedErrors,
          extraction_errors: extractionErrors,
          selected_article_id: selected.article.id,
          selected_evidence_kind: selected.evidenceKind ?? (selected.verificationStatus === "web_source" ? "web_article_text" : "primary_article_text"),
          provider_discovery: providerDiscovery
            ? {
                provider: providerDiscovery.provider ?? null,
                model: providerDiscovery.model ?? null,
                count: (providerDiscovery.items as unknown[] | undefined)?.length ?? 0,
                error: providerDiscovery.error ?? null,
              }
            : null,
          source_discovery: sourceDiscovery
            ? {
                status: sourceDiscovery.status,
                provider: sourceDiscovery.provider ?? null,
                model: sourceDiscovery.model ?? null,
                count: (sourceDiscovery.sources as unknown[]).length,
                rejected_count: (sourceDiscovery.failures as unknown[] | undefined)?.length ?? 0,
                error: sourceDiscovery.error ?? null,
              }
            : null,
          free_discovery: {
            feed_candidate_count:
              directCandidates.length
              + ((sourceDiscovery?.sources as Array<{ entries: unknown[] }> | undefined) ?? []).reduce((count, item) => count + item.entries.length, 0),
            reddit_candidate_count: redditSettled.flatMap((result) => (result.status === "fulfilled" ? result.value : [])).length,
            gdelt_candidate_count: gdeltSettled.flatMap((result) => (result.status === "fulfilled" ? result.value : [])).length,
          },
          candidate_curation: candidateCuration
            ? {
                provider: candidateCuration.provider ?? null,
                model: candidateCuration.model ?? null,
                considered_count: candidateCuration.consideredCount ?? 0,
                ranked_count: candidateCuration.rankedCount ?? 0,
                outcome: candidateCuration.outcome ?? null,
                trace_id: candidateCuration.traceId ?? null,
                error: candidateCuration.error ?? null,
                error_causes: candidateCuration.errorCauses ?? [],
              }
            : null,
          story_deduplication: {
            enabled: storyDeduplication.enabled,
            comparison_window_days: STORY_HISTORY_DAYS,
            history_count: recentPublishedStories.length,
            compared_count: storyDeduplication.compared,
            duplicate_count: storyDeduplication.duplicates,
            follow_up_count: storyDeduplication.followUps,
            uncertain_count: storyDeduplication.uncertain,
            semantic_ai_call_count: storyDeduplication.aiCalls,
            semantic_ai_call_limit: MAX_SEMANTIC_STORY_AI_CALLS,
          },
          ...(excludedTopicCodes.length ? { excluded_topic_policy: excludedTopicPolicySummary() } : {}),
          news_settings: settingsSnapshot,
        },
      });

      try {
        this.log.info?.(JSON.stringify({
          event: "research_outcome",
          outcome: "selected",
          trace_id: curationTraceId,
          search_run_id: run.id,
          article_id: selected.article.id,
        }));
      } catch {
        // Diagnostics must not change the durable research result.
      }

      return {
        runId: run.id,
        selected: selected as unknown as ResearchExecutionCandidate,
        candidates: articles as unknown as ResearchExecutionCandidate[],
        feedErrors,
        extractionErrors,
      };
    } catch (error) {
      try {
        this.log.warn?.(JSON.stringify({
          event: "research_outcome",
          outcome: signal?.aborted ? "cancelled" : "failed",
          trace_id: curationTraceId,
          search_run_id: run.id,
          error_code: safeResearchErrorCode(error, "research_failed"),
        }));
      } catch {
        // Keep persistence and the original failure as the source of truth.
      }
      if (!terminalRunRecorded) {
        await this.research.failSearchRun(run.id, error);
      }
      throw error;
    }
  }

  async setAsideArticle(article: ArticleRow, refusal: DraftRefusal): Promise<void> {
    await this.research.transitionArticle(article.id, "discovered", "rejected", {
      metadata: { ...(article.metadata ?? {}), draft_refusal: refusal },
    });
  }
}
