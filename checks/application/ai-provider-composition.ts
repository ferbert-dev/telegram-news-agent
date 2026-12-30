import assert from "node:assert/strict";
import test from "node:test";
import { Test } from "@nestjs/testing";

import {
  AiProvidersExhaustedError,
  createFallbackAiProvider,
  getAiProviderOrder,
} from "../../src/ai/ai-provider-composition.js";
import { createFallbackAiProvider as createLegacyFallbackAiProvider } from "../../src/ai-provider.js";
import { AiProvidersModule } from "../../src/ai/ai-providers.module.js";
import { AI_PROVIDER, GEMINI_CLIENT, GEMINI_SDK } from "../../src/ai/ai-provider.tokens.js";
import type { AiProviderFailureAlert } from "../../src/ai/ai-provider.contracts.js";
import { getTypedGeminiProviderConfig } from "../../src/ai/providers/gemini.provider.js";

test("typed composition preserves configured order and retries only transient failures", async () => {
  const calls: string[] = [];
  const provider = createFallbackAiProvider([
    { name: "openai", async searchNews() {
      calls.push("openai");
      throw Object.assign(new Error("rate limited"), { status: 429 });
    } },
    { name: "gemini", async searchNews() { calls.push("gemini"); return { provider: "gemini" }; } },
  ], { log: { warn() {} }, sleep: async () => {} });
  assert.equal((await provider.searchNews({})).provider, "gemini");
  assert.deepEqual(calls, ["openai", "openai", "openai", "gemini"]);
  assert.deepEqual(getAiProviderOrder({}), ["openai", "gemini"]);
});

test("every failed typed provider attempt emits one sanitized continuation alert", async () => {
  const alerts: AiProviderFailureAlert[] = [];
  let openAiCalls = 0;
  const provider = createFallbackAiProvider([
    {
      name: "openai",
      model: "gpt-5.4-2026-03-05",
      async generateStructured() {
        openAiCalls += 1;
        throw Object.assign(new Error("sensitive provider text"), { status: 429 });
      },
    },
    {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generateStructured() {
        return { provider: "gemini" };
      },
    },
  ], {
    log: { warn() {} },
    sleep: async () => {},
    failureNotifier: {
      async notify(input) {
        alerts.push(input);
      },
    },
  });

  assert.equal((await provider.generateStructured({
    usageOperation: "editorial_enrichment",
    prompt: "must never appear in an alert",
  })).provider, "gemini");
  assert.equal(openAiCalls, 3);
  assert.equal(alerts.length, 3);
  assert.equal(new Set(alerts.map((alert) => alert.attemptId)).size, 3);
  assert.deepEqual(alerts.map((alert) => alert.continuation), [
    "retrying_same_provider",
    "retrying_same_provider",
    "trying_next_provider",
  ]);
  assert.ok(alerts.every((alert) => alert.operation === "editorial_enrichment"));
  assert.ok(alerts.every((alert) => alert.errorCode === "rate_limited"));
  assert.equal(JSON.stringify(alerts).includes("sensitive provider text"), false);
  assert.equal(JSON.stringify(alerts).includes("must never appear"), false);
});

test("a failed incident notification never prevents provider fallback", async () => {
  const warnings: string[] = [];
  const provider = createFallbackAiProvider([
    {
      name: "openai",
      async generateStructured() {
        throw Object.assign(new Error("rejected"), { code: "authentication_failed" });
      },
    },
    {
      name: "gemini",
      async generateStructured() {
        return { provider: "gemini" };
      },
    },
  ], {
    log: { warn(message) { warnings.push(message); } },
    failureNotifier: {
      async notify() {
        throw new Error("Telegram unavailable");
      },
    },
  });

  assert.equal((await provider.generateStructured({})).provider, "gemini");
  assert.ok(warnings.some((warning) => warning.includes("ai_provider_failure_alert_failed")));
  assert.equal(warnings.some((warning) => warning.includes("Telegram unavailable")), false);
});

test("the final failed attempt reports application fallback to the baseline", async () => {
  const alerts: AiProviderFailureAlert[] = [];
  const provider = createFallbackAiProvider([
    {
      name: "openai",
      async generateStructured() {
        throw Object.assign(new Error("bad key"), { status: 401 });
      },
    },
  ], {
    log: { warn() {} },
    failureNotifier: {
      async notify(input) {
        alerts.push(input);
      },
    },
  });

  await assert.rejects(
    provider.generateStructured({ usageOperation: "editorial_enrichment" }),
    AiProvidersExhaustedError,
  );
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.errorCode, "authentication_failed");
  assert.equal(alerts[0]?.continuation, "request_failed");
});

test("typed composition retains Exa cap and one-shot boundaries", async () => {
  const calls: string[] = [];
  const provider = createFallbackAiProvider([
    { name: "exa", async searchFact() {
      calls.push("exa");
      throw Object.assign(new Error("cap"), { code: "exa_daily_search_cap", status: 429 });
    } },
    { name: "openai", async searchFact() { calls.push("openai"); return { provider: "openai" }; } },
  ], { log: { warn() {} }, sleep: async () => {} });
  await assert.rejects(provider.searchFact({}), AiProvidersExhaustedError);
  assert.deepEqual(calls, ["exa"]);
});

test("typed Exa fact search remains sequential and is never deadline-raced", async () => {
  let calls = 0;
  let scheduledTimeouts = 0;
  const provider = createFallbackAiProvider([
    { name: "exa", async searchFact() {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("network"), { code: "ECONNRESET" });
      return { provider: "exa" };
    } },
  ], {
    log: { warn() {} },
    sleep: async () => {},
    setTimeoutImpl() {
      scheduledTimeouts += 1;
      return scheduledTimeouts;
    },
  });
  assert.equal((await provider.searchFact({})).provider, "exa");
  assert.equal(calls, 2);
  assert.equal(scheduledTimeouts, 0);
});

test("Exa retry cap hard-stops before a paid fallback", async () => {
  const calls: string[] = [];
  const provider = createFallbackAiProvider([
    { name: "exa", async searchNews() {
      calls.push("exa");
      if (calls.length === 1) throw Object.assign(new Error("network"), { code: "ECONNRESET" });
      throw Object.assign(new Error("cap"), { code: "exa_daily_search_cap", status: 429 });
    } },
    { name: "openai", async searchNews() { calls.push("openai"); return { provider: "openai" }; } },
  ], { log: { warn() {} }, sleep: async () => {} });
  await assert.rejects(provider.searchNews({}), AiProvidersExhaustedError);
  assert.deepEqual(calls, ["exa", "exa"]);
});

test("typed composition preserves legacy fallback result and attempt order", async () => {
  const typedCalls: string[] = [];
  const legacyCalls: string[] = [];
  const createProviders = (calls: string[]) => [
    { name: "openai" as const, async generateStructured() {
      calls.push("openai");
      if (calls.length === 1) throw Object.assign(new Error("rate"), { status: 429 });
      return { provider: "openai", model: "o" };
    } },
    { name: "gemini" as const, async generateStructured() { calls.push("gemini"); return { provider: "gemini", model: "g" }; } },
  ];
  const typed = await createFallbackAiProvider(createProviders(typedCalls), { log: { warn() {} }, sleep: async () => {} }).generateStructured({});
  const legacy = await createLegacyFallbackAiProvider(createProviders(legacyCalls), { log: { warn() {} } as Console, sleep: async () => {} }).generateStructured({});
  assert.deepEqual(typed, legacy);
  assert.deepEqual(typedCalls, legacyCalls);
});

test("typed composition preserves legacy full transient retry exhaustion", async () => {
  const typedCalls: string[] = [];
  const legacyCalls: string[] = [];
  const typedDelays: number[] = [];
  const legacyDelays: number[] = [];
  const createProviders = (calls: string[]) => [
    { name: "openai" as const, async searchNews() {
      calls.push("openai");
      throw Object.assign(new Error("rate"), { status: 429 });
    } },
    { name: "gemini" as const, async searchNews() {
      calls.push("gemini");
      return { provider: "gemini" };
    } },
  ];
  const typed = createFallbackAiProvider(createProviders(typedCalls), {
    log: { warn() {} },
    random: () => 0.5,
    sleep: async (delayMs) => { typedDelays.push(delayMs); },
  });
  const legacy = createLegacyFallbackAiProvider(createProviders(legacyCalls), {
    log: { warn() {} } as Console,
    random: () => 0.5,
    sleep: async (delayMs) => { legacyDelays.push(delayMs); },
  });
  assert.deepEqual(await typed.searchNews({}), await legacy.searchNews({}));
  assert.deepEqual(typedCalls, ["openai", "openai", "openai", "gemini"]);
  assert.deepEqual(typedCalls, legacyCalls);
  assert.deepEqual(typedDelays, [250, 500]);
  assert.deepEqual(typedDelays, legacyDelays);
});

test("typed composition fails fast before provider work when already cancelled", async () => {
  const calls: string[] = [];
  const alerts: AiProviderFailureAlert[] = [];
  const cancellation = new Error("lease lost");
  cancellation.name = "AbortError";
  const controller = new AbortController();
  controller.abort(cancellation);
  const provider = createFallbackAiProvider([
    { name: "openai", async searchNews() { calls.push("openai"); return { provider: "openai" }; } },
    { name: "gemini", async searchNews() { calls.push("gemini"); return { provider: "gemini" }; } },
  ], {
    log: { warn() {} },
    failureNotifier: { async notify(input) { alerts.push(input); } },
  });
  await assert.rejects(provider.searchNews({ signal: controller.signal }), (error) => error === cancellation);
  assert.deepEqual(calls, []);
  assert.deepEqual(alerts, []);
});

test("typed composition stops retries and fallback after mid-operation cancellation", async () => {
  const calls: string[] = [];
  const alerts: AiProviderFailureAlert[] = [];
  const cancellation = new Error("lease lost");
  cancellation.name = "AbortError";
  const controller = new AbortController();
  const provider = createFallbackAiProvider([
    { name: "openai", async searchNews() {
      calls.push("openai");
      queueMicrotask(() => controller.abort(cancellation));
      return new Promise<never>(() => {});
    } },
    { name: "gemini", async searchNews() { calls.push("gemini"); return { provider: "gemini" }; } },
  ], {
    log: { warn() {} },
    failureNotifier: { async notify(input) { alerts.push(input); } },
    setTimeoutImpl() { return 1; },
    clearTimeoutImpl() {},
  });
  await assert.rejects(provider.searchNews({ signal: controller.signal }), (error) => error === cancellation);
  assert.deepEqual(calls, ["openai"]);
  assert.deepEqual(alerts, []);
});

test("typed composition uses fresh per-provider AbortSignal and bounded fallback windows", async () => {
  const signals: Array<AbortSignal | null> = [];
  const scheduledDelays: number[] = [];
  const provider = createFallbackAiProvider([
    { name: "openai", async searchNews(input: { signal?: AbortSignal }) {
      signals.push(input.signal ?? null);
      return new Promise<never>(() => {});
    } },
    { name: "gemini", async searchNews(input: { signal?: AbortSignal }) {
      signals.push(input.signal ?? null);
      return { provider: "gemini" };
    } },
  ], {
    log: { warn() {} },
    sleep: async () => {},
    providerDeadlineMs: 25,
    setTimeoutImpl(callback, delayMs) {
      scheduledDelays.push(delayMs);
      if (scheduledDelays.length === 1) queueMicrotask(callback);
      return scheduledDelays.length;
    },
    clearTimeoutImpl() {},
  });
  const result = await provider.searchNews({});
  assert.equal(result.provider, "gemini");
  assert.equal(signals.length, 2);
  assert.equal(signals[0] instanceof AbortSignal, true);
  assert.equal(signals[1] instanceof AbortSignal, true);
  assert.notEqual(signals[0], signals[1]);
  assert.equal(signals[0]?.aborted, true);
  assert.equal(signals[1]?.aborted, false);
  assert.equal(scheduledDelays.length, 2);
  assert.ok(scheduledDelays.every((delay) => delay >= 0 && delay <= 25));
});

test("Nest composition instantiates SDKs only through Symbol ports and leaves Gemini optional", async () => {
  const module = await Test.createTestingModule({
    imports: [AiProvidersModule.register({ env: { OPENAI_API_KEY: "test-key" } })],
  }).compile();
  try {
    assert.deepEqual(module.get(AI_PROVIDER).names, ["openai"]);
  } finally {
    await module.close();
  }
});

test("Gemini client uses the injected SDK Symbol override", async () => {
  const sdk = { models: { generateContent: async () => ({}) } };
  const builder = Test.createTestingModule({
    imports: [AiProvidersModule.register({ env: { GEMINI_API_KEY: "test-key" } })],
  });
  const module = await builder.overrideProvider(GEMINI_SDK).useValue(sdk).compile();
  try {
    assert.equal(module.get(GEMINI_CLIENT).client, sdk);
  } finally {
    await module.close();
  }
});

test("typed Gemini configuration defaults to the supported 3.8 Flash model", () => {
  assert.deepEqual(getTypedGeminiProviderConfig({ GEMINI_API_KEY: " key " }), {
    apiKey: "key",
    model: "gemini-3.8-flash",
  });
  assert.equal(
    getTypedGeminiProviderConfig({
      GEMINI_API_KEY: "key",
      GEMINI_MODEL: "gemini-custom",
    })?.model,
    "gemini-custom",
  );
});

test("a rejected credential takes a provider out of rotation instead of being retried forever", async () => {
  // A 401 is not a throttle, so it never opened the breaker: an invalid key was
  // retried three times on every single call, for the life of the process.
  // Measured on the integration stage as 1,967 rejections that produced
  // nothing and delayed every call by ~680ms before the fallback was tried.
  const calls: string[] = [];
  const alerts: AiProviderFailureAlert[] = [];
  const rejecting = {
    name: "openai",
    async generateStructured() {
      calls.push("openai");
      const error = new Error("Incorrect API key provided") as Error & { code: string };
      error.code = "authentication_failed";
      throw error;
    },
  };
  const working = {
    name: "gemini",
    async generateStructured() {
      calls.push("gemini");
      return { ok: true };
    },
  };

  const provider = createFallbackAiProvider([rejecting, working] as never, {
    log: { info() {}, warn() {}, error() {} },
    attemptRepository: null,
    failureNotifier: { async notify(input: AiProviderFailureAlert) { alerts.push(input); } },
    retry: { attempts: 3, baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
  } as never);

  for (let call = 0; call < 8; call += 1) {
    await provider.generateStructured({ prompt: `call-${call}` } as never);
  }

  const openaiCalls = calls.filter((name) => name === "openai").length;
  const geminiCalls = calls.filter((name) => name === "gemini").length;

  assert.equal(geminiCalls, 8, "every call must still be served by the working provider");
  // Two calls' worth of rejection is conclusive for a deterministic 401, so the
  // provider is skipped from the third call on. Without the break this would be
  // 8 calls x 3 attempts = 24.
  assert.ok(
    openaiCalls <= 6,
    `a rejected credential must stop being asked; it was attempted ${openaiCalls} times across 8 calls`,
  );
  assert.equal(
    alerts.length,
    openaiCalls,
    "breaker skips are not provider requests and must not create incident alerts",
  );
});

test("a long operation gets its own deadline, not the default one", async () => {
  // Editorial enrichment took 23 seconds on Gemini when it succeeded. Against
  // a 30-second ceiling that is not a margin. On the integration stage Gemini
  // then hit its quota, every enrichment fell to OpenAI, and the ledger
  // recorded seven timeouts at exactly the deadline -- so the editorial pass
  // never ran, and three published articles were the untouched baseline while
  // the prompt driving them was being rewritten.
  const deadlines: number[] = [];
  const provider = {
    name: "openai",
    model: "m",
    async generateStructured() {
      return { value: {}, usageEvents: [] };
    },
  };
  // A frozen clock, because the value under test is arithmetic between two
  // readings of it: the deadline is `now() + budget`, and the timer is set to
  // `deadline - now()`. With the real clock those two readings can differ by a
  // millisecond, and this asserted exact equality -- so it passed locally and
  // on the branch, then failed on a slower runner with `29999 !== 30000` and
  // turned main red. An exact assertion needs a clock that does not move.
  const composed = createFallbackAiProvider([provider as never], {
    log: { warn() {}, error() {}, info() {} } as never,
    now: () => new Date(1_700_000_000_000),
    setTimeoutImpl: (_callback: () => void, delayMs: number) => {
      deadlines.push(delayMs);
      return 0;
    },
    clearTimeoutImpl: () => undefined,
  });

  await composed.generateStructured({ usageOperation: "editorial_enrichment" });
  await composed.generateStructured({ usageOperation: "editorial_enrichment_retry" });
  await composed.generateStructured({ usageOperation: "editorial_draft" });
  await composed.generateStructured({ usageOperation: "editorial_enrichment_refine" });
  await composed.generateStructured({ usageOperation: "source_discovery" });

  assert.equal(deadlines[0], 290_000, "OpenAI writes the article at xhigh effort");
  assert.equal(deadlines[1], 290_000, "and its retry too");
  assert.equal(deadlines[2], 120_000, "editorial drafting gets the doubled draft deadline");
  assert.equal(deadlines[3], 180_000, "the third request gets the long deadline too");
  assert.equal(deadlines[4], 60_000, "everything else gets the doubled default");
});

for (const [usageOperation, openaiMs, geminiMs] of [
  ["feed_candidate_curation", 120_000, 60_000],
  ["fact_plan", 120_000, 60_000],
  ["editorial_enrichment", 290_000, 180_000],
  ["editorial_enrichment_retry", 290_000, 180_000],
] as const)
test(`${usageOperation} gets one ${openaiMs} ms window on OpenAI while Gemini gets ${geminiMs}`, async () => {
  const deadlines: number[] = [];
  let clock = 1_700_000_000_000;
  const composed = createFallbackAiProvider([
    {
      name: "openai",
      async generateStructured() {
        clock += 10_000;
        throw Object.assign(new Error("temporary OpenAI failure"), { status: 429 });
      },
    },
    {
      name: "gemini",
      async generateStructured() {
        return { value: {}, provider: "gemini", usageEvents: [] };
      },
    },
  ] as never, {
    log: { warn() {}, error() {}, info() {} } as never,
    now: () => new Date(clock),
    sleep: async () => {},
    setTimeoutImpl: (_callback: () => void, delayMs: number) => {
      deadlines.push(delayMs);
      return 0;
    },
    clearTimeoutImpl: () => undefined,
  });

  assert.equal(
    (await composed.generateStructured({ usageOperation })).provider,
    "gemini",
  );
  assert.deepEqual(
    deadlines,
    [openaiMs, openaiMs - 10_000, openaiMs - 20_000, geminiMs],
    "all OpenAI retries share one provider deadline; Gemini starts a fresh window",
  );
});

test("the last edit of an article goes to OpenAI only, under the model it really uses", async () => {
  const asked: string[] = [];
  const started: unknown[] = [];
  const provider = (name: string) => ({
    name,
    model: "main",
    modelFor: (input: Record<string, unknown>) =>
      input.usageOperation === "editorial_enrichment_refine" ? "strong" : null,
    async generateStructured() {
      asked.push(name);
      throw new Error("invalid answer");
    },
  });
  const composed = createFallbackAiProvider([provider("gemini"), provider("openai")] as never, {
    log: { warn() {} },
    attemptRepository: {
      async startAiProviderAttempt(input: { model: unknown }) { started.push(input.model); },
      async completeAiProviderAttempt() {},
    } as never,
  });
  await assert.rejects(composed.generateStructured({ usageOperation: "editorial_enrichment_refine" }));
  assert.deepEqual(asked, ["openai"]);
  await assert.rejects(composed.generateStructured({ usageOperation: "editorial_enrichment_retry" }));
  assert.deepEqual(asked, ["openai", "gemini", "openai"]);
  assert.deepEqual(started, ["strong", "main", "main"]);
});
