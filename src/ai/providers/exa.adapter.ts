import { createHash } from "node:crypto";
import type { z } from "zod";

import { exaUsageEvent } from "../../telemetry/ai-usage.adapters.js";
import type { AiProviderPort } from "../ai-provider.contracts.js";
import type { ExaConfig } from "./exa.config.js";
import { FactSearchEvidence, FeedDiscovery, NewsDiscovery } from "./search-answer-schemas.js";

const HOUR_MS = 60 * 60 * 1000;

type DailyCallStore = {
  get(key: string): { date: string; calls: number } | undefined;
  set(key: string, value: { date: string; calls: number }): void;
};

/** Shared by every adapter in the process, so that two of them do not get a cap each. */
const PROCESS_DAILY_SEARCH_USAGE: DailyCallStore = new Map();

// Which hosts may back a fact. The corroboration search has its own, wider policy
// in `src/editorial/corroboration/source-policy.ts`.
const OFFICIAL_HOSTS = [
  "europa.eu",
  "un.org",
  "who.int",
  "nato.int",
  "oecd.org",
  "worldbank.org",
  "esa.int",
];
const GOVERNMENT_HOSTS = [
  "gov.uk",
  "gov.au",
  "gov.ca",
  "gov.nz",
  "gov.sg",
  "gob.es",
  "gouv.fr",
  "bund.de",
];
const ACADEMIC_HOSTS = [
  "ac.uk",
  "edu.au",
  "edu.ca",
  "arxiv.org",
  "doi.org",
  "nature.com",
  "science.org",
  "cell.com",
  "pnas.org",
  "nejm.org",
];
const REPUTABLE_NEWS_HOSTS = [
  "reuters.com",
  "apnews.com",
  "bbc.com",
  "bbc.co.uk",
  "dw.com",
  "theguardian.com",
  "ft.com",
  "bloomberg.com",
  "npr.org",
  "politico.com",
  "euronews.com",
  "aljazeera.com",
  "tagesschau.de",
  "spiegel.de",
  "zeit.de",
  "elpais.com",
  "lemonde.fr",
];

type ExaResult = {
  title?: string | null;
  url?: string;
  text?: string;
  highlights?: unknown;
  author?: string | null;
  publishedDate?: string | null;
  publishedAt?: string | null;
};

type ExaResponse = { requestId?: string; results?: Array<ExaResult | null> };

/** The one call of `exa-js` that this adapter makes. */
export type ExaClient = {
  search(query: string, options: Record<string, unknown>): Promise<ExaResponse>;
};

type SearchInput = {
  query?: string;
  topicCodes?: unknown[];
  customTopics?: unknown[];
  windowHours?: number;
  limit?: number;
};

type FactSearchInput = { query?: string; expectedClaim?: string };

type SourceKind = NonNullable<z.infer<typeof FactSearchEvidence>["fact"]>["sourceKind"];

export class ExaDailySearchCapError extends Error {
  readonly code = "exa_daily_search_cap";
  readonly status = 429;
  constructor(cap: number) {
    super(`Exa daily search cap of ${cap} calls was reached`);
    this.name = "ExaDailySearchCapError";
  }
}

function limitedText(value: unknown, maximum: number): string | null {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, maximum) : null;
}

function publicHttpUrl(value: unknown): string | null {
  const text = String(value ?? "");
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    return null;
  }
  url.hash = "";
  return url.toString();
}

function normalizedDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

function searchTerms({ query, topicCodes, customTopics }: SearchInput): string {
  const values = [query, ...(topicCodes ?? []), ...(customTopics ?? [])];
  return [...new Set(values.map((value) => limitedText(value, 180)).filter(Boolean))]
    .join(" ")
    .slice(0, 900);
}

function highlightsOf(result: ExaResult | null): string[] {
  if (!Array.isArray(result?.highlights)) return [];
  return result.highlights
    .map((highlight) => limitedText(highlight, 500))
    .filter((highlight) => highlight !== null);
}

function normalizeNewsResults(response: ExaResponse, limit: number) {
  const items = [];
  for (const result of response?.results ?? []) {
    const title = limitedText(result?.title, 300);
    const url = publicHttpUrl(result?.url);
    const summary = limitedText(highlightsOf(result).join(" ") || result?.text, 1_500);
    if (!title || !url || !summary) continue;
    items.push({
      title,
      url,
      summary,
      publishedAt: normalizedDate(result?.publishedDate ?? result?.publishedAt),
      author: limitedText(result?.author, 200),
    });
    if (items.length >= limit) break;
  }
  return NewsDiscovery.parse({ items });
}

function matchesHost(hostname: string, allowedHosts: readonly string[]): boolean {
  return allowedHosts.some(
    (allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`),
  );
}

function sourceKind(url: string): SourceKind | null {
  const hostname = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  if (hostname.endsWith(".gov") || matchesHost(hostname, GOVERNMENT_HOSTS)) return "government";
  if (hostname.endsWith(".edu") || matchesHost(hostname, ACADEMIC_HOSTS)) return "academic";
  if (matchesHost(hostname, OFFICIAL_HOSTS)) return "official";
  if (matchesHost(hostname, REPUTABLE_NEWS_HOSTS)) return "reputable_news";
  return null;
}

/** The first result from a trusted host, quoted by its own highlight and never by other page text. */
function normalizeFactResult(response: ExaResponse): z.infer<typeof FactSearchEvidence> {
  for (const result of response?.results ?? []) {
    const sourceUrl = publicHttpUrl(result?.url);
    const sourceTitle = limitedText(result?.title, 300);
    const evidenceText = highlightsOf(result)[0];
    const kind = sourceUrl ? sourceKind(sourceUrl) : null;
    if (!sourceUrl || !sourceTitle || !evidenceText || !kind) continue;
    return FactSearchEvidence.parse({
      fact: { claim: evidenceText, sourceUrl, sourceTitle, sourceKind: kind, evidenceText },
    });
  }
  return { fact: null };
}

function looksLikeFeedUrl(url: URL): boolean {
  return (
    /(?:^|[/.?&=_-])(rss|atom|feed)(?:$|[/.?&=_-])/i.test(`${url.pathname}${url.search}`) ||
    /\.(?:rss|atom|xml)$/i.test(url.pathname)
  );
}

function normalizeFeedResults(response: ExaResponse, limit: number) {
  const items = [];
  for (const result of response?.results ?? []) {
    const feedUrl = publicHttpUrl(result?.url);
    if (!feedUrl) continue;
    const parsed = new URL(feedUrl);
    if (!looksLikeFeedUrl(parsed)) continue;
    items.push({
      name:
        limitedText(result?.title, 160) ??
        parsed.hostname.replace(/^www\./, "").slice(0, 160),
      feedUrl,
      homepageUrl: parsed.origin,
    });
    if (items.length >= limit) break;
  }
  return FeedDiscovery.parse({ items });
}

export function createExaProvider(
  config: ExaConfig,
  {
    client,
    now = () => new Date(),
    capStore = PROCESS_DAILY_SEARCH_USAGE,
  }: { client: ExaClient; now?: () => Date; capStore?: DailyCallStore },
): AiProviderPort {
  const quotaKey = createHash("sha256").update(config.apiKey).digest("hex");

  const reserveSearch = () => {
    const date = now().toISOString().slice(0, 10);
    const current = capStore.get(quotaKey);
    const calls = current?.date === date ? current.calls : 0;
    if (calls >= config.dailySearchCap) {
      throw new ExaDailySearchCapError(config.dailySearchCap);
    }
    capStore.set(quotaKey, { date, calls: calls + 1 });
  };

  const executeSearch = async (
    query: string,
    options: Record<string, unknown>,
    operation: string,
  ) => {
    reserveSearch();
    const response = await client.search(query, { type: config.searchType, ...options });
    return {
      response,
      answeredBy: {
        provider: "exa",
        model: config.model,
        usageEvents: [exaUsageEvent(response, { model: config.model, operation })],
      },
    };
  };

  return {
    name: "exa",
    model: config.model,

    async testConnection() {
      const { response, answeredBy } = await executeSearch(
        "OpenAI official AI product news",
        { numResults: 1, includeDomains: ["openai.com"], contents: false },
        "health_check",
      );
      return {
        ok: true,
        resultCount: Array.isArray(response?.results) ? response.results.length : 0,
        ...answeredBy,
      };
    },

    async searchNews(request: Record<string, unknown> = {}) {
      const input = request as SearchInput;
      const limit = Math.max(
        1,
        Math.min(config.maxResults, Number(input.limit) || config.maxResults),
      );
      const query = searchTerms(input);
      if (!query) throw new Error("Exa news search query is empty");
      const windowHours = Math.max(1, Math.min(24 * 30, Number(input.windowHours) || 48));
      const { response, answeredBy } = await executeSearch(
        query,
        {
          category: "news",
          numResults: limit,
          startPublishedDate: new Date(now().valueOf() - windowHours * HOUR_MS).toISOString(),
          contents: { text: { maxCharacters: 2_000 }, highlights: { query } },
        },
        "news_search",
      );
      return { ...normalizeNewsResults(response, limit), ...answeredBy };
    },

    async searchFact(request: Record<string, unknown> = {}) {
      const { query: question, expectedClaim } = request as FactSearchInput;
      const query = searchTerms({ query: question, customTopics: [expectedClaim] });
      if (!query) throw new Error("Exa fact search query is empty");
      const { response, answeredBy } = await executeSearch(
        query,
        {
          numResults: Math.min(5, config.maxResults),
          contents: { text: { maxCharacters: 3_500 }, highlights: { query } },
        },
        "editorial_fact_search",
      );
      return { ...normalizeFactResult(response), ...answeredBy };
    },

    async searchFeeds(request: Record<string, unknown> = {}) {
      const input = request as SearchInput;
      const limit = Math.max(
        1,
        Math.min(8, config.maxResults, Number(input.limit) || config.maxResults),
      );
      const subjects = searchTerms(input) || "technology science world news";
      const { response, answeredBy } = await executeSearch(
        `official RSS or Atom feed ${subjects}`.slice(0, 900),
        { numResults: limit, contents: { text: { maxCharacters: 500 } } },
        "feed_source_search",
      );
      return { ...normalizeFeedResults(response, limit), ...answeredBy };
    },
  };
}
