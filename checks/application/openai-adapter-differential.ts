import assert from "node:assert/strict";
import test from "node:test";

import OpenAI from "openai";
import { z } from "zod";

import { createOpenAiProvider as createLegacy, getOpenAiConfig } from "../../src/openai-provider.js";
import { createOpenAiProvider as createTyped, type OpenAiClient } from "../../src/ai/providers/openai.adapter.js";
import { getTypedOpenAiProviderConfig, OPENAI_MAIN_MODEL, openaiProviderDescriptor } from "../../src/ai/providers/openai.provider.js";

/**
 * Runs the frozen `src/openai-provider.js` beside its typed version: same requests
 * to OpenAI, same result, same error with the same diagnostics. Both go through the
 * real SDK with a fake network, because the SDK itself checks the answer against
 * the schema that the adapter hands over.
 */
type Answer = Record<string, unknown> | Error;
type Provider = Record<string, (input: Record<string, unknown>) => Promise<unknown>>;

const CONFIG = { apiKey: "test-key", model: "gpt-5.4", reasoningEffort: "medium" };
const signal = new AbortController().signal;

function describe(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const { name, message, code, status, providerDiagnostics, cause } = error as Error & Record<string, unknown>;
  return { name, message, code, status, providerDiagnostics, cause: describe(cause) };
}

async function run(
  create: (client: OpenAiClient) => unknown,
  method: string,
  input: Record<string, unknown>,
  answer: Answer,
) {
  const requests: string[] = [];
  const options: unknown[] = [];
  const sdk = new OpenAI({
    apiKey: CONFIG.apiKey,
    maxRetries: 0,
    fetch: async (url, init) => {
      requests.push(`${init?.method} ${String(url)} ${String(init?.body)}`);
      if (answer instanceof Error) throw answer;
      const { httpStatus = 200, ...body } = answer;
      return Response.json(body, { status: httpStatus as number });
    },
  });
  const client = {
    responses: {
      parse(request: never, option: never) {
        options.push(option);
        return sdk.responses.parse(request, option);
      },
    },
  } as unknown as OpenAiClient;
  const provider = create(client) as Provider;
  try {
    return { requests, options, value: await provider[method]!(input) };
  } catch (error) {
    return { requests, options, error: describe(error) };
  }
}

async function same(method: string, input: Record<string, unknown>, answer: Answer, label: string) {
  const legacy = await run((client) => createLegacy(CONFIG, { client } as never), method, input, answer);
  const typed = await run((client) => createTyped(CONFIG, { client }), method, input, answer);
  // The requests are compared as text: the order of the keys is part of what the model reads.
  assert.deepEqual(typed, legacy, `${method}: ${label}`);
  assert.equal(typed.requests.length, 1, `${method}: ${label}`);
  return typed;
}

type Extra = { annotations?: unknown[]; output?: unknown[]; usage?: undefined };
const text = (value: unknown, { annotations = [], output = [], ...extra }: Extra = {}) => ({
  id: "resp-1",
  object: "response",
  status: "completed",
  output: [
    ...output,
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: typeof value === "string" ? value : JSON.stringify(value), annotations }],
    },
  ],
  usage: {
    input_tokens: 30, input_tokens_details: { cached_tokens: 4 },
    output_tokens: 8, output_tokens_details: { reasoning_tokens: 2 },
  },
  ...extra,
});
const searched = (...urls: unknown[]) => ({
  output: [{ type: "web_search_call", status: "completed", action: { type: "search", sources: urls.map((url) => ({ url })) } }],
});
const REFUSAL = {
  id: "resp-2", object: "response", status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "No." }] }],
};
const CUT_OFF = {
  id: "resp-3", object: "response", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [],
  usage: { input_tokens: 5, output_tokens: 1 },
};
const QUOTA = { httpStatus: 429, error: { message: "quota", type: "insufficient_quota", code: "insufficient_quota" } };
const FAILURES: Record<string, Answer> = {
  "a refusal": REFUSAL,
  "a cut-off answer": CUT_OFF,
  "prose": text("Sorry"),
  "a quota error": QUOTA,
  "a network error": new Error("down"),
};

const structured = {
  systemInstruction: "Return status.",
  input: { b: 1, a: "text" },
  // `format: uri` has to be taken out of the schema at any depth.
  zodSchema: z.object({ status: z.literal("OK"), links: z.array(z.object({ url: z.url() })).nullable() }),
  schemaName: "status",
};

test("structured generation: same request, value, usage and diagnostics", async () => {
  const answers: Record<string, Answer> = {
    ...FAILURES,
    "a valid answer": text({ status: "OK", links: [{ url: "https://example.com/" }] }),
    "no usage": text({ status: "OK", links: null }, { usage: undefined }),
    "the wrong shape": text({ status: "NO", links: null }),
    "a bad address": text({ status: "OK", links: [{ url: "nope" }] }),
  };
  for (const [label, answer] of Object.entries(answers)) {
    await same("generateStructured", structured, answer, label);
    await same("generateStructured", { ...structured, signal, usageOperation: "topic_filter" }, answer, label);
  }
  // Guards the comparison itself: both sides must really reach these ends.
  const good = await same("generateStructured", structured, answers["a valid answer"]!, "valid");
  assert.deepEqual((good.value as { value: unknown }).value, { status: "OK", links: [{ url: "https://example.com/" }] });
  assert.equal((good.value as { usageEvents: unknown[] }).usageEvents.length, 1);
  assert.doesNotMatch(good.requests[0]!, /"format":"uri"/);
  const refused = await same("generateStructured", structured, REFUSAL, "refused");
  const { code, providerDiagnostics } = refused.error as { code: string; providerDiagnostics: { refusal: boolean } };
  assert.equal(code, "structured_output_missing");
  assert.equal(providerDiagnostics.refusal, true);
  assert.ok((await same("generateStructured", structured, answers["a bad address"]!, "address")).error);
});

test("news search: same prompt and the same rules for the answer", async () => {
  const article = { title: "T", url: "https://example.com/a", summary: "S", publishedAt: null, author: null };
  const cases: Record<string, Answer> = {
    ...FAILURES,
    "valid articles": text({ items: [article] }, searched("https://example.com/a")),
    "no articles, no usage": text({ items: [] }, { usage: undefined }),
    "a bad address": text({ items: [{ ...article, url: "nope" }] }),
    "eleven articles": text({ items: Array(11).fill(article) }),
  };
  const inputs: Record<string, unknown>[] = [
    { query: "news", windowHours: 48 },
    { query: "news", windowHours: 24, limit: 3, languageCode: "uk", topicCodes: ["nature"], customTopics: ["Море"], signal },
    { query: "news", windowHours: 24, languageCode: "xx", excludedTopics: [{ code: "war_conflict", description: "War" }] },
  ];
  for (const input of inputs) {
    for (const [label, answer] of Object.entries(cases)) await same("searchNews", input, answer, label);
  }
  const found = await same("searchNews", inputs[0]!, cases["valid articles"]!, "found");
  assert.deepEqual((found.value as { items: unknown }).items, [article]);
});

test("feed search: same prompt, limit and address rules", async () => {
  const feed = { name: "Publisher", feedUrl: "https://example.com/feed.xml", homepageUrl: null };
  const cases: Record<string, Answer> = {
    ...FAILURES,
    "a feed": text({ items: [feed] }, searched()),
    "an ftp address": text({ items: [{ ...feed, feedUrl: "ftp://example.com/f" }] }),
    "a short name": text({ items: [{ ...feed, name: "P" }] }),
  };
  for (const [label, answer] of Object.entries(cases)) await same("searchFeeds", {}, answer, label);
  for (const limit of [undefined, 0, -4, 3, 50, "5", "many"]) {
    await same("searchFeeds", { topicCodes: ["history"], languageCode: "de", limit, signal }, cases["a feed"]!, `limit ${limit}`);
  }
  const found = await same("searchFeeds", {}, cases["a feed"]!, "found");
  assert.deepEqual((found.value as { items: unknown }).items, [feed]);
});

test("fact search: a fact counts only when the search really returned its page", async () => {
  const fact = {
    claim: "C", sourceUrl: "https://example.edu/result", sourceTitle: "R", sourceKind: "academic", evidenceText: "E",
  };
  const page = searched("https://example.edu/result/#part", undefined, "", "mailto:a@example.edu");
  const cases: Record<string, Answer> = {
    ...FAILURES,
    "a fact from the searched pages": text({ fact }, page),
    "a fact from a cited page": text({ fact }, { annotations: [{ type: "url_citation", url: "https://example.edu/result" }] }),
    "another page": text({ fact }, searched("https://example.com/")),
    "no search": text({ fact }),
    "no fact": text({ fact: null }, page),
    "an unknown kind of source": text({ fact: { ...fact, sourceKind: "blog" } }, page),
    "a claim that is too long": text({ fact: { ...fact, claim: "x".repeat(501) } }, page),
    "an address without http": text({ fact: { ...fact, sourceUrl: "mailto:a@example.edu" } }, page),
  };
  const input = { query: "q", expectedClaim: "C" };
  for (const [label, answer] of Object.entries(cases)) {
    await same("searchFact", input, answer, label);
    await same("searchFact", { ...input, languageCode: "uk", signal }, answer, label);
  }
  for (const label of ["a fact from the searched pages", "a fact from a cited page"]) {
    const found = await same("searchFact", input, cases[label]!, label);
    assert.deepEqual((found.value as { fact: unknown }).fact, fact, label);
  }
});

test("the settings are read the same way, except the model", () => {
  const attempt = (read: (env: NodeJS.ProcessEnv) => unknown, env: NodeJS.ProcessEnv) => {
    try {
      return read(env);
    } catch (error) {
      return describe(error);
    }
  };
  for (const env of [
    {},
    { OPENAI_API_KEY: "  " },
    { OPENAI_REASONING_EFFORT: "wrong" },
    { OPENAI_API_KEY: " key " },
    { OPENAI_API_KEY: "key", OPENAI_MODEL: " other ", OPENAI_REASONING_EFFORT: " HIGH " },
    { OPENAI_API_KEY: "key", OPENAI_MODEL: " ", OPENAI_REASONING_EFFORT: " " },
    { OPENAI_API_KEY: "key", OPENAI_REASONING_EFFORT: "minimal" },
  ] as NodeJS.ProcessEnv[]) {
    // Only the legacy runtime takes the model from the environment.
    const legacy = attempt(getOpenAiConfig, env) as Record<string, unknown> | null;
    const expected = legacy && "model" in legacy ? { ...legacy, model: OPENAI_MAIN_MODEL } : legacy;
    assert.deepEqual(attempt(getTypedOpenAiProviderConfig, env), expected, JSON.stringify(env));
  }
});

test("the OpenAI descriptor builds the typed adapter with the same face as the old one", () => {
  const client = { responses: {} };
  const adapter = openaiProviderDescriptor.createAdapter(CONFIG, client)!;
  const legacy = createLegacy(CONFIG, { client } as never)!;
  const { modelFor, ...sameAsLegacy } = adapter;
  assert.equal(typeof modelFor, "function");
  assert.deepEqual(Object.keys(sameAsLegacy), Object.keys(legacy));
  assert.equal(adapter.name, "openai");
  assert.equal(adapter.model, CONFIG.model);
});
