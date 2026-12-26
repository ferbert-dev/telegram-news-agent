import assert from "node:assert/strict";
import test from "node:test";

/**
 * The `/status` screen, legacy against typed, on shared fixtures.
 *
 * `src/telegram/transport/telegram-status.ts` replaces the frozen
 * `src/telegram-status.js`. Both sides get the same input here, and the text or
 * the error, the repository calls, the Telegram calls, the result and the
 * cooldown must be equal.
 */

import * as legacy from "../../src/telegram-status.js";
import type { FallbackAiProvider } from "../../src/ai/ai-provider-composition.js";
import type { LegacyPersistenceFacade } from "../../src/persistence/legacy-persistence.facade.js";
import { TelegramLegacyStatusGateway } from "../../src/telegram/transport/telegram-legacy-feature.gateways.js";
import * as typed from "../../src/telegram/transport/telegram-status.js";

type Row = Record<string, unknown>;
type Screen = {
  parseStatusCallback(data: unknown): unknown;
  renderSystemStatus(view: unknown, options?: { timeZone?: string }): string;
  showSystemStatus(input: unknown): Promise<unknown>;
  handleStatusCallback(callback: unknown, parsed: unknown, dependencies: unknown): Promise<unknown>;
};
const LEGACY = legacy as unknown as Screen;
const TYPED = typed as unknown as Screen;

const NAMES = ["openai", "gemini", "exa"];
const SUMMER = "2026-08-21T12:00:00.000Z";
const WINTER = "2026-12-20T23:30:00.000Z";
const usage = (row: Row) => ({ dashboard: { providers: [row] }, providerNames: NAMES });
const attempt = (row: Row) => ({
  dashboard: { providers: [{ provider: "openai", request_count: 2, last_success_at: SUMMER }] },
  attemptHealth: [row],
  providerNames: NAMES,
});

const VIEWS: Record<string, unknown> = {
  "one call": usage({ provider: "openai", request_count: 1, last_success_at: SUMMER }),
  "calls as text": usage({ provider: "gemini", request_count: "12", last_success_at: WINTER }),
  "calls without a time": usage({ provider: "exa", request_count: 3, last_success_at: null }),
  "idle today": usage({ provider: "exa", request_count: "0", last_success_at: SUMMER }),
  "never used": usage({ provider: "exa", request_count: 0, last_success_at: null }),
  "unusable count": usage({ provider: "openai", request_count: "many" }),
  "broken time": usage({ provider: "openai", request_count: 1, last_success_at: "soon" }),
  "a provider without a line": usage({ provider: "openrouter", request_count: 9, last_success_at: SUMMER }),
  "two rows for one provider": {
    dashboard: { providers: [{ provider: "exa", request_count: 1 }, { provider: "exa", request_count: 2 }] },
    providerNames: NAMES,
  },
  "failed, stored code": attempt({ provider: "openai", status: "failed", error_code: "rate_limited", started_at: SUMMER, completed_at: WINTER }),
  "failed, camel-case code": attempt({ provider: "openai", status: "failed", errorCode: "timeout", started_at: SUMMER }),
  "failed, both codes": attempt({ provider: "openai", status: "failed", error_code: "timeout", errorCode: "rate_limited", started_at: SUMMER }),
  "failed, no code or time": attempt({ provider: "openai", status: "failed", error_code: null }),
  "succeeded": attempt({ provider: "openai", status: "succeeded", started_at: SUMMER }),
  "failed but disabled": { ...attempt({ provider: "openai", status: "failed" }), providerNames: ["exa"] },
  "test passed and recorded": { providerNames: NAMES, testResult: { ok: true, usageRecorded: true } },
  "test passed, not recorded": { providerNames: NAMES, testResult: { ok: true, usageRecorded: false } },
  "test failed": { providerNames: NAMES, testResult: { ok: false, errorCode: "timeout" } },
  "test failed, Exa disabled": { providerNames: ["openai"], testResult: { ok: false, errorCode: "timeout" } },
  "test result over a failed attempt": {
    ...attempt({ provider: "exa", status: "failed", error_code: "timeout" }),
    testResult: { ok: true, usageRecorded: true },
  },
  "version with unsafe signs": { appVersion: "v1.2.3+<b>abc</b>\n!" },
  "very long version": { appVersion: "9".repeat(200) },
  "version of unsafe signs only": { appVersion: "<>" },
  "null version": { appVersion: null },
  "null dashboard": { dashboard: null, providerNames: NAMES },
  empty: {},
  undefined: undefined,
};
const OPTIONS = [undefined, {}, { timeZone: "Asia/Tokyo" }, { timeZone: "Mars/Base" }];

function outcome(run: () => unknown): Row {
  try {
    return { value: run() };
  } catch (error) {
    // The engine words a missing argument by the caller's own source text.
    const { name, message } = error as Error;
    return name === "TypeError" ? { name } : { name, message };
  }
}

test("the text is equal for every status and time zone", () => {
  const outcomes: Row[] = [];
  for (const [name, view] of Object.entries(VIEWS)) {
    for (const options of OPTIONS) {
      const label = `${name}, ${JSON.stringify(options)}`;
      const expected = outcome(() => LEGACY.renderSystemStatus(view, options));
      assert.deepEqual(outcome(() => TYPED.renderSystemStatus(view, options)), expected, label);
      outcomes.push(expected);
    }
  }
  // The fixtures must reach each branch, or equal outputs prove little.
  for (const expected of [
    /⚪ OpenAI · disabled/, /🟢 OpenAI · 1 call today · last 21 Aug, 14:00/, /🟢 Gemini · 12 calls today · last 21 Dec, 00:30/,
    /last never/, /🟡 Exa · ready, no calls today/, /🟡 Exa · configured, no successful call/,
    /failed \(rate_limited\) · 21 Dec/, /failed \(timeout\) · 21 Aug/, /failed \(provider_failed\) · never/,
    /live search passed · usage recorded/, /usage record not confirmed/, /live test failed \(timeout\)/, /Version: local/,
  ]) {
    assert.ok(outcomes.some(({ value }) => expected.test(String(value))), String(expected));
  }
  assert.ok(outcomes.some(({ name }) => name === "RangeError"));
});

test("the button data is read the same way", () => {
  for (const data of ["status:test:exa", "status:test:gemini", "status:test:exa ", "STATUS:TEST:EXA", "", null, undefined, 1]) {
    assert.deepEqual(TYPED.parseStatusCallback(data), LEGACY.parseStatusCallback(data), String(data));
  }
  assert.deepEqual(typed.parseStatusCallback("status:test:exa"), { action: "test_exa" });
});

const USAGE_EVENT = {
  provider: "exa", providerResponseId: "exa-1", model: "exa-search:auto", operation: "health_check",
  inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, webSearchCalls: 1,
  estimatedCostUsd: null, pricing: null,
};
const CALLBACK = { id: "cb", from: { id: 5 }, message: { message_id: 7, chat: { id: 9, type: "private" } } };

type Scenario = {
  /** The name of the step that throws. */
  fail?: string;
  providerNames?: string[];
  usageEvents?: unknown;
  testError?: unknown;
  /** Leaves these methods out of the repository. */
  without?: string[];
  noRow?: boolean;
  extra?: Row;
  callback?: unknown;
  parsed?: unknown;
  /** Minutes at which the button is pressed; the first press is minute 0. */
  presses?: number[];
};

function rig(scenario: Scenario) {
  const calls: unknown[] = [];
  const step = (name: string, args: unknown[]) => {
    calls.push([name, ...structuredClone(args)]);
    if (scenario.fail === name) throw new Error(`${name} failed`);
  };
  const repository: Row = {
    async getDailyUsageDashboard(...args: unknown[]) {
      step("dashboard", args);
      return { summary: { request_count: 1 }, providers: [{ provider: "exa", request_count: 1, last_success_at: SUMMER }] };
    },
    async getLatestAiProviderAttemptHealth(...args: unknown[]) {
      step("health", args);
      return [{ provider: "gemini", status: "failed", error_code: "timeout", started_at: SUMMER }];
    },
    async recordAiUsage(...args: unknown[]) {
      step("usage", args);
      return scenario.noRow ? null : { id: "1" };
    },
  };
  for (const name of scenario.without ?? []) delete repository[name];
  const time = { minute: 0 };
  return {
    calls,
    time,
    dependencies: {
      token: "token",
      channelId: "@channel",
      chatId: 9,
      repository,
      callTelegram: async (_token: string, method: string, payload: Row) => step(method, [_token, payload]),
      aiProvider: {
        async testExaConnection(...args: unknown[]) {
          step("exa", args);
          if ("testError" in scenario) throw scenario.testError;
          return { usageEvents: "usageEvents" in scenario ? scenario.usageEvents : [USAGE_EVENT] };
        },
      },
      providerNames: scenario.providerNames ?? NAMES,
      appVersion: "v1.2.3",
      now: () => new Date(Date.parse(SUMMER) + time.minute * 60_000),
      ...scenario.extra,
    },
  };
}

const settled = (run: Promise<unknown>) =>
  run.then((value) => ({ value }), (error: Error) => ({ name: error.name, message: error.message }));

test("opening the screen makes the same calls, also when one fails", async () => {
  const run = async (screen: Screen, scenario: Scenario) => {
    const { calls, dependencies } = rig(scenario);
    const result = await settled(screen.showSystemStatus(dependencies));
    return { calls, result };
  };
  const scenarios: Scenario[] = [
    {}, { providerNames: ["openai"] }, { providerNames: [] }, { without: ["getLatestAiProviderAttemptHealth"] },
    { extra: { timeZone: "Asia/Tokyo" } }, { extra: { appVersion: undefined } },
    { fail: "dashboard" }, { fail: "health" }, { fail: "sendMessage" },
  ];
  for (const scenario of scenarios) {
    const expected = await run(LEGACY, scenario);
    assert.deepEqual(await run(TYPED, scenario), expected, JSON.stringify(scenario));
    assert.ok(expected.calls.length > 0);
  }
});

const httpError = (statusCode: number) => Object.assign(new Error("secret detail"), { name: "ExaError", statusCode });
const coded = (code: string, extra: Row = {}) => Object.assign(new Error("secret detail"), { code, ...extra });
const named = (name: string) => Object.assign(new Error("secret detail"), { name });

test("the Exa test makes the same calls, writes the same usage and keeps the same cooldown", async (t) => {
  const warnings: unknown[] = [];
  t.mock.method(console, "warn", (line: unknown) => { warnings.push(line); });
  const run = async (screen: Screen, scenario: Scenario) => {
    warnings.length = 0;
    const { calls, dependencies, time } = rig(scenario);
    const cooldownStore = new Map<string, number>();
    const results: unknown[] = [];
    for (const minute of scenario.presses ?? [0]) {
      time.minute = minute;
      results.push(await settled(screen.handleStatusCallback(
        "callback" in scenario ? scenario.callback : CALLBACK,
        "parsed" in scenario ? scenario.parsed : { action: "test_exa" },
        { ...dependencies, cooldownStore },
      )));
    }
    return { calls, results, cooldown: [...cooldownStore], warnings: [...warnings] };
  };
  const errors: unknown[] = [
    ...[400, 401, 402, 403, 404, 408, 422, 429, 500, 502, 503, 599].map(httpError),
    // The daily search cap of the Exa provider itself.
    coded("exa_daily_search_cap", { status: 429 }),
    ...["ECONNRESET", "ENOTFOUND", "ETIMEDOUT", "ECONNREFUSED", "ai_providers_exhausted", "rate_limited", "insufficient_quota"].map((code) => coded(code)),
    ...["AbortError", "TimeoutError", "ZodError"].map(named),
    new SyntaxError("Unexpected token"), new TypeError("fetch failed"), "a text", null, undefined,
  ];
  const scenarios: Scenario[] = [
    {}, { usageEvents: undefined }, { usageEvents: [] }, { usageEvents: [null, USAGE_EVENT] }, { usageEvents: [USAGE_EVENT, USAGE_EVENT] },
    { noRow: true }, { without: ["recordAiUsage"] }, { fail: "usage" },
    { fail: "answerCallbackQuery" }, { fail: "dashboard" }, { fail: "health" }, { fail: "editMessageText" }, { fail: "exa" },
    { extra: { timeZone: "Asia/Tokyo" } }, { providerNames: ["openai"] }, { providerNames: [] }, { extra: { appVersion: undefined } },
    { callback: { id: "other", from: { id: 6 }, message: { message_id: 8, chat: { id: 10 } } } },
    { presses: [0, 1, 4.99, 5, 6] }, { presses: [0, 1], fail: "exa" },
    { parsed: null }, { parsed: {} }, { parsed: { action: "other" } },
    { callback: null }, { callback: { ...CALLBACK, from: {} } }, { callback: { ...CALLBACK, message: { message_id: 7 } } },
    { callback: { ...CALLBACK, message: { chat: { id: 9 } } } },
    ...errors.map((testError) => ({ testError })),
  ];
  const seen: unknown[] = [];
  for (const scenario of scenarios) {
    const expected = await run(LEGACY, scenario);
    const label = JSON.stringify({ ...scenario, testError: String(scenario.testError) });
    assert.deepEqual(await run(TYPED, scenario), expected, label);
    assert.doesNotMatch(JSON.stringify(expected), /secret detail/);
    seen.push(expected);
  }
  const all = JSON.stringify(seen);
  for (const expected of [
    /tested recently/, /Skipped an Exa live test/, /Invalid status callback/, /missing its private binding/,
    /usage record not confirmed/, /ai_usage_record_failed/, /failed with sanitized code/, /\(authentication_failed\)/,
    /\(quota_exhausted\)/, /\(rate_limited\)/, /\(timeout\)/, /\(upstream_unavailable\)/, /\(network_error\)/, /\(invalid_response\)/,
  ]) {
    assert.match(all, expected);
  }
});

test("without a store of its own, the cooldown is shared between presses", async () => {
  for (const screen of [LEGACY, TYPED]) {
    const { calls, dependencies } = rig({});
    await screen.handleStatusCallback(CALLBACK, { action: "test_exa" }, dependencies);
    await screen.handleStatusCallback(CALLBACK, { action: "test_exa" }, dependencies);
    assert.equal(calls.filter((call) => (call as unknown[])[0] === "exa").length, 1);
  }
});

test("without a clock of its own, the screen uses the current time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(WINTER) });
  for (const screen of [LEGACY, TYPED]) {
    const { calls, dependencies } = rig({ extra: { now: undefined } });
    await screen.showSystemStatus(dependencies);
    await screen.handleStatusCallback(CALLBACK, { action: "test_exa" }, { ...dependencies, cooldownStore: new Map() });
    const times = calls.map((call) => call as [string, Row]).filter(([name]) => name === "dashboard").map(([, input]) => input.now);
    assert.deepEqual(times, [WINTER, WINTER]);
  }
});

test("a provider error is named like the attempt log names it", async () => {
  // The intended difference. The typed runtime's own classifier, which the
  // attempt log uses, also accepts other spellings of a known text code and
  // the name "SyntaxError", and reads no HTTP status from a numeric `code` or
  // from a number above 599. Only the name of the error can differ.
  const cases: [unknown, string, string][] = [
    [{ code: 401 }, "authentication_failed", "provider_failed"],
    [{ status: 600 }, "upstream_unavailable", "provider_failed"],
    [{ code: "RATE_LIMITED" }, "provider_failed", "rate_limited"],
    [{ code: "RATE_LIMITED", statusCode: 500 }, "upstream_unavailable", "rate_limited"],
    [{ name: "SyntaxError" }, "provider_failed", "invalid_response"],
  ];
  const name = async (screen: Screen, testError: unknown) => {
    const { dependencies } = rig({ testError });
    const result = await screen.handleStatusCallback(CALLBACK, { action: "test_exa" }, { ...dependencies, cooldownStore: new Map() });
    return /sanitized code (\w+)\./.exec((result as { auditResult: string }).auditResult)?.[1];
  };
  for (const [error, old, current] of cases) {
    assert.deepEqual([await name(LEGACY, error), await name(TYPED, error)], [old, current], JSON.stringify(error));
  }
});

// The gateway casts its dependencies, so a mismatch with the real ones would
// compile silently there. It fails `npm run typecheck` here instead.
type Fits<Real, Port> = Real extends Port ? true : false;
const repositoryFits: Fits<LegacyPersistenceFacade, typed.SystemStatusRepository> = true;
const providerFits: Fits<FallbackAiProvider, typed.ExaConnectionTester> = true;

test("the /status gateway shows the real text and runs the real Exa test", async () => {
  assert.ok(repositoryFits && providerFits);
  const { calls, dependencies } = rig({});
  const gateway = new TelegramLegacyStatusGateway(
    "token", "@channel", dependencies.repository,
    async (token, method, payload) => { await dependencies.callTelegram(token, method, payload as Row); return {}; },
    dependencies.aiProvider, () => NAMES, "v1.2.3", undefined, dependencies.now, "Asia/Tokyo",
  );
  const base = { updateId: 1, channelId: "@channel", actorId: 5, chatId: 9, chatType: "private" as const };
  const opened = await gateway.execute({ ...base, updateKind: "status_command", route: { kind: "status", action: "open" } });
  assert.equal(opened.status, "status_ready");
  const press = () => gateway.execute({
    ...base, updateKind: "status_callback",
    route: {
      kind: "status", action: "callback",
      payload: { callbackId: "cb", messageId: 7, action: typed.parseStatusCallback("status:test:exa") },
    },
  });
  assert.deepEqual(await press(), {
    status: "status_updated",
    result: { auditResult: "Completed one explicit Exa live search and refreshed provider status." },
  });
  assert.deepEqual(await press(), {
    status: "status_updated", result: { auditResult: "Skipped an Exa live test during its cooldown." },
  });

  const expected = rig({ extra: { timeZone: "Asia/Tokyo" } });
  await LEGACY.showSystemStatus(expected.dependencies);
  const cooldownStore = new Map();
  for (const _ of [1, 2]) {
    await LEGACY.handleStatusCallback(CALLBACK, { action: "test_exa" }, { ...expected.dependencies, cooldownStore });
  }
  assert.deepEqual(calls, expected.calls);
});
