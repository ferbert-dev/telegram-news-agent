import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";

import { Exa } from "exa-js";

import {
  createExaProvider as createLegacy,
  getExaProviderConfig,
} from "../../src/exa-provider.js";
import { createExaProvider as createTyped } from "../../src/ai/providers/exa.adapter.js";
import { getExaConfig, type ExaConfig } from "../../src/ai/providers/exa.config.js";
import { exaProviderDescriptor } from "../../src/ai/providers/exa.provider.js";

/**
 * Runs the frozen `src/exa-provider.js` beside its typed version: same searches,
 * same result, same error. Both go through the real SDK, which talks to a local server.
 */
type Answer = Record<string, unknown> | Error;
type Provider = Record<string, (input?: Record<string, unknown>) => Promise<unknown>>;
type Outcome = { value?: Record<string, unknown>; error?: unknown };

const CONFIG: ExaConfig = {
  apiKey: "test-key", searchType: "auto", model: "exa-search:auto", dailySearchCap: 2, maxResults: 8,
};
const NOW = () => new Date("2026-08-20T12:00:00.000Z");

function build(create: unknown, config: ExaConfig, options: Record<string, unknown>): Provider {
  return (create as (config: ExaConfig, options: Record<string, unknown>) => Provider)(config, options);
}

function describe(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const { name, message, code, status } = error as Error & Record<string, unknown>;
  return { name, message, code, status };
}

async function attempt(action: () => unknown): Promise<Outcome> {
  try {
    return { value: await action() as Record<string, unknown> };
  } catch (error) {
    return { error: describe(error) };
  }
}

type Exchange = { requests: unknown[][]; answer: Answer };
const exchange: Exchange = { requests: [], answer: {} };
// The SDK brings its own `fetch`, so a replaced global one would never be called.
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  exchange.requests.push([request.method, request.url, request.headers["x-api-key"], JSON.parse(body)]);
  if (exchange.answer instanceof Error) {
    request.socket.destroy();
    return;
  }
  const { httpStatus = 200, ...answer } = exchange.answer;
  response.writeHead(httpStatus as number, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify(answer));
});
let baseUrl = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function same(
  method: string,
  input: Record<string, unknown> | undefined,
  answer: Answer,
  label: string,
  config = CONFIG,
) {
  const run = async (create: unknown) => {
    Object.assign(exchange, { requests: [], answer });
    const provider = build(create, config, {
      client: new Exa(config.apiKey, baseUrl), now: NOW, capStore: new Map(),
    });
    const outcome = await attempt(() => provider[method]!(input));
    return { requests: exchange.requests, ...outcome };
  };
  const legacy = await run(createLegacy);
  const typed = await run(createTyped);
  assert.deepEqual(typed, legacy, `${method}: ${label}`);
  return typed;
}

const page = (extra: Record<string, unknown> = {}) => ({
  id: "1", title: "A  title", url: "https://www.nasa.gov/a#part", highlights: ["  An \n excerpt. "], text: "Body", ...extra,
});
const results = (...items: unknown[]) => ({ requestId: "exa-1", results: items });
const FAILURES: Record<string, Answer> = {
  "nothing found": results(),
  "no list": { requestId: "exa-2" },
  "a quota error": { httpStatus: 429, error: "quota", tag: "RATE_LIMIT" },
  "a network error": new Error("down"),
};
const PAGES: Record<string, Answer> = {
  ...FAILURES,
  "a page": results(page()),
  "pages without a title, address or text": results(
    page({ title: null }), page({ url: undefined }), page({ highlights: undefined, text: "" }), page({ url: "nope" }),
  ),
  "addresses that are not public pages": results(
    page({ url: "ftp://nasa.gov/a" }), page({ url: "https://user:pass@nasa.gov/a" }), page({ url: "https://:pass@nasa.gov/a" }), page({ url: "mailto:a@nasa.gov" }),
  ),
  "text only": results(page({ highlights: undefined })),
  "highlights that are empty or not a list": results(page({ highlights: [" ", null, "Second"] }), page({ highlights: "text" })),
  "long values": results(page({ title: "t".repeat(400), author: "a".repeat(300), highlights: Array(5).fill("h".repeat(700)), text: "x" })),
  "dates and authors": results(
    page({ publishedDate: "2026-08-20T09:00:00Z", author: "Reporter" }),
    page({ publishedDate: "yesterday", author: " " }),
    page({ publishedAt: "2026-08-19" }),
  ),
  "twelve pages": results(...Array.from({ length: 12 }, (_, index) => page({ url: `https://example.com/feed-${index}.xml` }))),
};

test("news search: same request, limits and answer", async () => {
  for (const [label, answer] of Object.entries(PAGES)) await same("searchNews", { query: "news" }, answer, label);
  for (const input of [
    undefined, {}, { query: "  " }, { topicCodes: ["nature", "nature"], customTopics: ["Море", null, "x".repeat(300)] },
    { query: "q", limit: 0 }, { query: "q", limit: -3 }, { query: "q", limit: 3 }, { query: "q", limit: 50 }, { query: "q", limit: "5" },
    { query: "q", windowHours: 0 }, { query: "q", windowHours: -1 }, { query: "q", windowHours: 9_999 }, { query: "q", windowHours: "many" },
    { customTopics: Array.from({ length: 9 }, (_, index) => `${index}${"y".repeat(170)}`) },
  ]) {
    await same("searchNews", input, PAGES["twelve pages"]!, JSON.stringify(input));
  }
  // Guards the comparison itself: both sides must really reach these ends.
  const found = await same("searchNews", { query: "news" }, PAGES["a page"]!, "found");
  assert.deepEqual(found.value!.items, [
    { title: "A title", url: "https://www.nasa.gov/a", summary: "An excerpt.", publishedAt: null, author: null },
  ]);
  assert.equal(found.requests.length, 1);
  assert.ok((await same("searchNews", { query: "news" }, FAILURES["a quota error"]!, "quota")).error);
  const empty = await same("searchNews", {}, PAGES["a page"]!, "empty");
  assert.deepEqual([empty.requests.length, (empty.error as Error).message], [0, "Exa news search query is empty"]);
});

test("feed search: same request, limits and feed addresses", async () => {
  for (const [label, answer] of Object.entries(PAGES)) await same("searchFeeds", undefined, answer, label);
  const addresses = [
    "https://example.com/rss", "https://example.com/?format=atom", "https://www.example.com/news.xml#x",
    "https://example.com/feedback", "https://example.com/", "https://example.com/a.RSS", "http://example.com/my-feed/1",
  ];
  const answer = results(...addresses.map((url) => page({ url })), page({ url: addresses[2], title: null }));
  for (const limit of [undefined, 0, -4, 2, 50, "5", "many"]) {
    await same("searchFeeds", { topicCodes: ["history"], limit }, answer, `limit ${limit}`);
    await same("searchFeeds", { limit }, PAGES["twelve pages"]!, `limit ${limit}`, { ...CONFIG, maxResults: 10 });
  }
  await same("searchFeeds", { customTopics: Array.from({ length: 9 }, (_, index) => `${index}${"y".repeat(170)}`) }, answer, "long");
  await same("searchFeeds", {}, results(page({ url: addresses[0], title: "T" })), "a name that is too short");
  const found = await same("searchFeeds", {}, answer, "found");
  assert.equal((found.value!.items as unknown[]).length, 6);
});

test("fact search: same trusted hosts and the same excerpt", async () => {
  const input = { query: "q", expectedClaim: "C" };
  for (const [label, answer] of Object.entries(PAGES)) await same("searchFact", input, answer, label);
  for (const other of [undefined, {}, { query: "q" }, { expectedClaim: "C" }]) {
    await same("searchFact", other, PAGES["a page"]!, JSON.stringify(other));
  }
  await same("searchFact", input, PAGES["a page"]!, "few results", { ...CONFIG, maxResults: 2 });
  const kinds: Record<string, string | null> = {
    "nasa.gov": "government", "www.gov.uk": "government", "x.gob.es": "government", "bund.de": "government",
    "gov.au": "government", "gov.ca": "government", "gov.nz": "government", "gov.sg": "government", "gouv.fr": "government",
    "mit.edu": "academic", "ox.ac.uk": "academic", "a.edu.au": "academic", "a.edu.ca": "academic", "arxiv.org": "academic",
    "doi.org": "academic", "nature.com": "academic", "science.org": "academic", "cell.com": "academic", "pnas.org": "academic",
    "nejm.org": "academic", "ec.europa.eu": "official", "un.org": "official", "who.int": "official", "nato.int": "official",
    "oecd.org": "official", "worldbank.org": "official", "esa.int": "official", "reuters.com": "reputable_news",
    "apnews.com": "reputable_news", "bbc.com": "reputable_news", "bbc.co.uk": "reputable_news", "dw.com": "reputable_news",
    "theguardian.com": "reputable_news", "ft.com": "reputable_news", "bloomberg.com": "reputable_news", "npr.org": "reputable_news",
    "politico.com": "reputable_news", "euronews.com": "reputable_news", "aljazeera.com": "reputable_news",
    "tagesschau.de": "reputable_news", "spiegel.de": "reputable_news", "zeit.de": "reputable_news", "elpais.com": "reputable_news",
    "lemonde.fr": "reputable_news", "nasa.gov.attacker.com": null, "notreuters.com": null, "example.com": null,
  };
  for (const [host, kind] of Object.entries(kinds)) {
    const { value } = await same("searchFact", input, results(page({ url: `https://${host}/a` })), host);
    assert.equal((value!.fact as { sourceKind: string } | null)?.sourceKind ?? null, kind, host);
  }
  const found = await same("searchFact", input, results(page({ url: "https://example.com/" }), page()), "second page");
  assert.deepEqual(found.value!.fact, {
    claim: "An excerpt.", sourceUrl: "https://www.nasa.gov/a", sourceTitle: "A title", sourceKind: "government", evidenceText: "An excerpt.",
  });
});

test("connection test: same minimal search", async () => {
  for (const [label, answer] of Object.entries(PAGES)) await same("testConnection", undefined, answer, label);
});

test("the configured search type and model reach every request and usage event", async () => {
  const config = { ...CONFIG, searchType: "fast", model: "custom" };
  for (const method of ["searchNews", "searchFeeds", "searchFact", "testConnection"]) {
    const { requests, value } = await same(method, { query: "q" }, PAGES["a page"]!, "own settings", config);
    assert.equal((requests[0]![3] as { type: string }).type, "fast", method);
    assert.equal(value!.model, "custom", method);
    assert.equal((value!.usageEvents as Array<{ model: string }>)[0]!.model, "custom", method);
  }
});

test("every API key has a daily cap of its own", async () => {
  const run = async (create: unknown) => {
    const capStore = new Map();
    const client = { search: async () => results() };
    const outcomes = [];
    for (const apiKey of ["one", "two", "one"]) {
      const provider = build(create, { ...CONFIG, apiKey, dailySearchCap: 1 }, { client, now: NOW, capStore });
      outcomes.push(await attempt(() => provider.searchFeeds!()));
    }
    return outcomes;
  };
  const outcomes = await run(createTyped);
  assert.deepEqual(outcomes, await run(createLegacy));
  assert.deepEqual(outcomes.map((outcome) => Boolean(outcome.error)), [false, false, true]);
});

test("the daily cap is shared in one process, counts failed calls and starts again the next day", async () => {
  const run = async (create: unknown) => {
    let calls = 0;
    const client = {
      async search() {
        calls += 1;
        if (calls === 1) throw new Error("down");
        return results();
      },
    };
    const config = { ...CONFIG, apiKey: "shared-cap-key" };
    const first = build(create, config, { client });
    const second = build(create, config, { client });
    const outcomes = [
      await attempt(() => first.searchNews!({ query: "a" })),
      await attempt(() => second.searchFeeds!()),
      await attempt(() => first.searchFact!({ query: "c" })),
    ];
    return { calls, outcomes };
  };
  const typed = await run(createTyped);
  assert.deepEqual(typed, await run(createLegacy));
  assert.equal(typed.calls, 2);
  assert.deepEqual(typed.outcomes[2]!.error, {
    name: "ExaDailySearchCapError", message: "Exa daily search cap of 2 calls was reached", code: "exa_daily_search_cap", status: 429,
  });

  const nextDay = async (create: unknown) => {
    const days = ["20", "20", "21"].map((day) => new Date(`2026-08-${day}T23:59:00.000Z`));
    const provider = build(create, { ...CONFIG, dailySearchCap: 1 }, {
      client: { search: async () => results() }, now: () => days.shift()!, capStore: new Map(),
    });
    const outcomes = [];
    for (let index = 0; index < 3; index += 1) outcomes.push(await attempt(() => provider.searchFeeds!()));
    return outcomes;
  };
  const outcomes = await nextDay(createTyped);
  assert.deepEqual(outcomes, await nextDay(createLegacy));
  assert.deepEqual(outcomes.map((outcome) => Boolean(outcome.error)), [false, true, false]);
});

test("the settings are read the same way", async () => {
  const on = { EXA_ENABLED: "true", EXA_API_KEY: " key " };
  const environments: NodeJS.ProcessEnv[] = [
    {}, { EXA_API_KEY: "key" }, { EXA_ENABLED: "true" }, { ...on, EXA_API_KEY: " " }, on,
    ...["1", "YES", " on ", "0", "no", "off", "false", " ", "maybe"].map((EXA_ENABLED) => ({ ...on, EXA_ENABLED })),
    ...["auto", "fast", "hybrid", "instant", "keyword", " NEURAL ", " ", "deep"].map((EXA_SEARCH_TYPE) => ({ ...on, EXA_SEARCH_TYPE })),
    ...["1", " 12 ", " ", "0", "1000", "1001", "1.5", "ten", "0x10"].map((EXA_DAILY_SEARCH_CAP) => ({ ...on, EXA_DAILY_SEARCH_CAP })),
    ...["1", "10", "11", "-1", ""].map((EXA_MAX_RESULTS) => ({ ...on, EXA_MAX_RESULTS })),
    { ...on, EXA_MODEL: " custom " }, { ...on, EXA_MODEL: " " },
  ];
  for (const env of environments) {
    assert.deepEqual(
      await attempt(() => getExaConfig(env)),
      await attempt(() => getExaProviderConfig(env)),
      JSON.stringify(env),
    );
  }
  assert.deepEqual(getExaConfig(on), { ...CONFIG, apiKey: "key", dailySearchCap: 20 });
});

test("the Exa descriptor builds the typed adapter with the same face as the old one", () => {
  const client = { search() {} };
  const adapter = exaProviderDescriptor.createAdapter(CONFIG, client)!;
  const legacy = createLegacy(CONFIG, { client } as never)!;
  assert.deepEqual(Object.keys(adapter), Object.keys(legacy));
  assert.equal(adapter.name, "exa");
  assert.equal(adapter.model, CONFIG.model);
});
