import assert from "node:assert/strict";
import test from "node:test";

import { z } from "zod";

import { createGeminiProvider as createLegacy } from "../../src/gemini-provider.js";
import { createGeminiProvider as createTyped, type GeminiClient } from "../../src/ai/providers/gemini.adapter.js";
import { geminiProviderDescriptor } from "../../src/ai/providers/gemini.provider.js";

/**
 * Runs the frozen `src/gemini-provider.js` beside its typed version: same requests
 * to Gemini, same result, same error with the same diagnostics.
 */
type Answer = Record<string, unknown> | null | Error;
type Provider = Record<string, (input: Record<string, unknown>) => Promise<unknown>>;

const CONFIG = { apiKey: "test-key", model: "gemini-test" };
const signal = new AbortController().signal;

function describe(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const { name, message, code, status, providerDiagnostics, cause } = error as Error & Record<string, unknown>;
  return { name, message, code, status, providerDiagnostics, cause: describe(cause) };
}

async function run(
  create: (client: GeminiClient) => unknown,
  method: string,
  input: Record<string, unknown>,
  answers: Answer[],
) {
  const requests: unknown[] = [];
  const queue = [...answers];
  const client = {
    models: {
      async generateContent(request: unknown) {
        requests.push(request);
        const next = queue.shift();
        if (next === undefined) throw new Error("unexpected extra request");
        if (next instanceof Error) throw next;
        return next;
      },
    },
  } as unknown as GeminiClient;
  const provider = create(client) as Provider;
  try {
    return { requests, value: await provider[method]!(input) };
  } catch (error) {
    return { requests, error: describe(error) };
  }
}

async function same(method: string, input: Record<string, unknown>, answers: Answer[], label: string) {
  const legacy = await run((client) => createLegacy(CONFIG, { client } as never), method, input, answers);
  const typed = await run((client) => createTyped(CONFIG, { client }), method, input, answers);
  // Compared as text too: the order of the keys is part of what Gemini reads.
  assert.deepEqual(typed, legacy, `${method}: ${label}`);
  assert.equal(JSON.stringify(typed.requests), JSON.stringify(legacy.requests), `${method}: ${label}`);
  return typed;
}

const text = (value: unknown, extra: Record<string, unknown> = {}) => ({
  text: typeof value === "string" ? value : JSON.stringify(value),
  responseId: "resp-1",
  usageMetadata: {
    promptTokenCount: 30, cachedContentTokenCount: 4, candidatesTokenCount: 8, thoughtsTokenCount: 2,
  },
  ...extra,
});
const grounded = (...uris: unknown[]) => ({
  candidates: [
    {
      finishReason: "STOP",
      groundingMetadata: { webSearchQueries: ["one", "two"], groundingChunks: uris.map((uri) => ({ web: { uri } })) },
    },
    {},
  ],
});

const Status = z.object({ status: z.literal("OK") });
const structured = {
  systemInstruction: "Return status.",
  input: { b: 1, a: "text" },
  zodSchema: Status,
  jsonSchema: { type: "object" },
};

test("structured generation: same request, value, usage and diagnostics", async () => {
  const answers: Record<string, Answer> = {
    "a valid answer": text({ status: "OK" }, grounded()),
    "a fenced answer": text('```json\n{"status":"OK"}\n```'),
    "no usage": { text: '{"status":"OK"}' },
    "the wrong shape": text({ status: "NO" }),
    "not JSON": text("Sorry"),
    "no text": { responseId: "r", candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: {} },
    "a blocked prompt": { promptFeedback: { blockReason: "SAFETY" } },
    "an SDK error": Object.assign(new Error("quota"), { status: 429, code: "RESOURCE_EXHAUSTED" }),
  };
  for (const [label, answer] of Object.entries(answers)) {
    await same("generateStructured", structured, [answer], label);
    await same("generateStructured", { ...structured, signal, usageOperation: "topic_filter" }, [answer], label);
  }
  // Guards the comparison itself: both sides must really reach these ends.
  const blocked = await same("generateStructured", structured, [answers["a blocked prompt"]!], "blocked");
  assert.equal((blocked.error as { code: string }).code, "model_refusal");
  const wrong = await same("generateStructured", structured, [answers["the wrong shape"]!], "wrong");
  assert.equal((wrong.error as { code: string }).code, "schema_validation_failed");
});

const article = { title: "T", url: "https://example.com/a", summary: "S", publishedAt: null, extra: "dropped" };
const NEWS_INPUTS: Record<string, unknown>[] = [
  { query: "news", windowHours: 48 },
  { query: "news", windowHours: 24, limit: 3, languageCode: "uk", topicCodes: ["nature"], customTopics: ["Море"], signal },
  { query: "news", windowHours: 24, languageCode: "xx", excludedTopics: [{ code: "war_conflict", description: "War" }] },
];

test("news search: same prompt, and the same second request when the answer needs repair", async () => {
  const cases: Record<string, Answer[]> = {
    "valid articles": [text({ items: [article] }, grounded("https://example.com/a"))],
    "no articles": [text({ items: [] })],
    "prose, then a repaired answer": [text("Here are the news"), text({ items: [article] })],
    "a bad address, then a repaired answer": [text({ items: [{ ...article, url: "nope" }] }), text({ items: [] })],
    "eleven articles, then a refusal": [text({ items: Array(11).fill(article) }), { promptFeedback: { blockReason: "OTHER" } }],
    "no text": [{ responseId: "r" }],
    "an SDK error": [new Error("down")],
  };
  for (const input of NEWS_INPUTS) {
    for (const [label, answers] of Object.entries(cases)) await same("searchNews", input, answers, label);
  }
  const repaired = await same("searchNews", NEWS_INPUTS[0]!, cases["prose, then a repaired answer"]!, "repaired");
  assert.equal(repaired.requests.length, 2);
  assert.equal((repaired.value as { usageEvents: unknown[] }).usageEvents.length, 2);
});

test("feed search: same prompt, limit and address rules", async () => {
  const feed = { name: "Publisher", feedUrl: "https://example.com/feed.xml", homepageUrl: null };
  const cases: Record<string, Answer[]> = {
    "a feed": [text({ items: [feed] })],
    "an ftp address, then a repaired answer": [text({ items: [{ ...feed, feedUrl: "ftp://example.com/f" }] }), text({ items: [feed] })],
    "an address that is none, twice": [text({ items: [{ ...feed, feedUrl: "nope" }] }), text({ items: [{ ...feed, feedUrl: "" }] })],
    "a short name, then prose": [text({ items: [{ ...feed, name: "P" }] }), text("no")],
    "no text": [{}],
  };
  for (const [label, answers] of Object.entries(cases)) {
    for (const limit of [undefined, 0, -4, 3, 50, "5", "many"]) {
      await same("searchFeeds", { topicCodes: ["history"], languageCode: "de", limit, signal }, answers, `${label}, limit ${limit}`);
    }
    await same("searchFeeds", {}, answers, label);
  }
});

test("fact search: a fact counts only when the search really returned its page", async () => {
  const fact = {
    claim: "C", sourceUrl: "https://example.edu/result", sourceTitle: "R", sourceKind: "academic", evidenceText: "E",
  };
  const page = grounded("https://example.edu/result/#part", undefined, "", "mailto:a@example.edu");
  const cases: Record<string, Answer> = {
    "a grounded fact": text({ fact }, page),
    "another page": text({ fact }, grounded("https://example.com/")),
    "no grounding": text({ fact }),
    "no fact": text({ fact: null }, page),
    "an unknown kind of source": text({ fact: { ...fact, sourceKind: "blog" } }, page),
    "an extra field": text({ fact: { ...fact, more: 1 } }, page),
    "a missing field": text({ fact: { ...fact, claim: undefined } }, page),
    "a claim that is too long": text({ fact: { ...fact, claim: "x".repeat(501) } }, page),
    "an address without http": text({ fact: { ...fact, sourceUrl: "mailto:a@example.edu" } }, page),
    "prose": text("I found nothing", page),
    "no text": { candidates: [] },
    "an SDK error": new Error("down"),
  };
  for (const [label, answer] of Object.entries(cases)) {
    await same("searchFact", { query: "q", expectedClaim: "C" }, [answer], label);
    await same("searchFact", { query: "q", expectedClaim: "C", languageCode: "uk", signal }, [answer], label);
  }
  const found = await same("searchFact", { query: "q", expectedClaim: "C" }, [cases["a grounded fact"]!], "found");
  assert.deepEqual((found.value as { fact: unknown }).fact, fact);
});

test("the Gemini descriptor builds the typed adapter with the same face as the old one", () => {
  const client = { models: {} };
  const adapter = geminiProviderDescriptor.createAdapter(CONFIG, client)!;
  const legacy = createLegacy(CONFIG, { client } as never)!;
  assert.deepEqual(Object.keys(adapter), Object.keys(legacy));
  assert.equal(adapter.name, "gemini");
  assert.equal(adapter.model, CONFIG.model);
});
