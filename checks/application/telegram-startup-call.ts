import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { resolveRuntimeIdentity, startNewsAgentRuntime } from "../../src/composition/runtime-entry.js";
import { ensurePollingMode } from "../../src/telegram/transport/telegram-polling-mode.js";
import { callTelegram } from "../../src/telegram.js";
import type { LegacyCallTelegram } from "../../src/telegram/transport/telegram-call.adapter.js";
import {
  createStartupTelegramCall,
  STARTUP_BUDGET_MS,
} from "../../src/telegram/transport/telegram-startup-call.js";

type Answer = { status: number; body: unknown } | "network";

const ok = (result: unknown): Answer => ({ status: 200, body: { ok: true, result } });
const refused = (status: number, description: string): Answer => ({
  status,
  body: { ok: false, error_code: status, description },
});
const NO_WEBHOOK = ok({ url: "" });
const ME = ok({ id: 7, username: "news_bot" });

/** Answers in order and repeats the last one. Drives the real Bot API caller. */
function fakeFetch(answers: Answer[]): { fetchImpl: typeof fetch; methods: string[] } {
  const methods: string[] = [];
  const fetchImpl = (async (url: string) => {
    methods.push(String(url).split("/").at(-1) as string);
    const answer = answers[Math.min(methods.length, answers.length) - 1];
    if (answer === "network") throw new TypeError("fetch failed");
    return new Response(
      typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body),
      { status: answer.status },
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, methods };
}

function rig(answers: Answer[], attemptMs = 0) {
  const { fetchImpl, methods } = fakeFetch(answers);
  const delays: number[] = [];
  const logs: string[] = [];
  let clock = 0;
  const call = createStartupTelegramCall(
    (token, method, body, options) => {
      clock += attemptMs;
      return (callTelegram as unknown as LegacyCallTelegram)(token, method, body, {
        ...options,
        fetchImpl,
      });
    },
    {
      now: () => clock,
      sleepImpl: async (ms) => { delays.push(ms); clock += ms; },
      log: { warn: (line: string) => { logs.push(line); } },
    },
  );
  const start = async () => {
    await ensurePollingMode({ token: "secret-token", migrateWebhook: false, callTelegram: call });
    return resolveRuntimeIdentity("secret-token", "@channel", call as typeof callTelegram);
  };
  return { start, methods, delays, logs, elapsed: () => clock };
}

for (const [name, fault] of [
  ["a network fault", "network"],
  ["a server error", refused(502, "Bad Gateway")],
  ["a server error without JSON", { status: 503, body: "<html>" }],
  ["a cut-off answer", { status: 200, body: "{\"ok\":tr" }],
] as [string, Answer][]) {
  test(`start-up survives ${name}`, async () => {
    const run = rig([fault, NO_WEBHOOK, fault, fault, ME]);
    assert.deepEqual(await run.start(), {
      botUsername: "news_bot", botId: 7, channelId: "@channel",
    });
    assert.deepEqual(run.methods, ["getWebhookInfo", "getWebhookInfo", "getMe", "getMe", "getMe"]);
    assert.deepEqual(run.delays, [1_000, 1_000, 2_000]);
    assert.equal(run.logs.length, 3);
    assert.doesNotMatch(run.logs.join(), /secret-token/u);
  });
}

test("start-up waits as long as a rate limit asks", async () => {
  const run = rig([refused(429, "Too Many Requests: retry after 12"), NO_WEBHOOK, ME]);
  await run.start();
  assert.deepEqual(run.delays, [12_000]);
});

test("start-up gives up at once when the rate limit outlasts the budget", async () => {
  const run = rig([refused(429, "Too Many Requests: retry after 600")]);
  await assert.rejects(run.start(), /retry after 600/u);
  assert.deepEqual(run.delays, []);
});

test("a lasting fault ends the start within one shared budget", async () => {
  const run = rig(["network", "network", NO_WEBHOOK, "network"], 5_000);
  await assert.rejects(run.start(), /Telegram getMe request failed/u);
  assert.ok(run.methods.length > 4);
  assert.ok(run.elapsed() <= STARTUP_BUDGET_MS, `${run.elapsed()} ms`);
});

test("a wrong token and a set webhook stop the start at once", async () => {
  const wrongToken = rig([refused(401, "Unauthorized")]);
  await assert.rejects(wrongToken.start(), /Unauthorized/u);
  assert.deepEqual(wrongToken.methods, ["getWebhookInfo"]);
  assert.deepEqual(wrongToken.delays, []);

  const webhook = rig([ok({ url: "https://example.test/hook" })]);
  await assert.rejects(webhook.start(), /webhook is configured/u);
  assert.deepEqual(webhook.methods, ["getWebhookInfo"]);
});

test("a hanging request is cut off within the budget", async (t: TestContext) => {
  const timeouts: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  let clock = 0;
  const call = createStartupTelegramCall(async () => ({}), { now: () => clock });
  await call("token", "getWebhookInfo", {});
  clock = 42_000;
  await call("token", "getMe", {});
  assert.deepEqual(timeouts, [10_000, 3_000]);
});

test("the budget leaves room for the rest of the start within the release gate", () => {
  // The gate waits 300 s. After these requests come the command menu (10 s),
  // the lease (70 s), a long poll (25 s), a health probe and three checks.
  assert.equal(STARTUP_BUDGET_MS, 45_000);
});

test("the runtime itself starts through the retrying call", async (t: TestContext) => {
  const { fetchImpl, methods } = fakeFetch(["network", NO_WEBHOOK, "network", refused(401, "Unauthorized")]);
  t.mock.method(globalThis, "fetch", fetchImpl);
  t.mock.method(console, "warn", () => {});
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  process.env.TELEGRAM_BOT_TOKEN = "token";
  process.env.TELEGRAM_CHANNEL_ID = "@channel";
  await assert.rejects(
    startNewsAgentRuntime({ env: { TELEGRAM_UPDATE_MODE: "polling" } }),
    /Unauthorized/u,
  );
  assert.deepEqual(methods, ["getWebhookInfo", "getWebhookInfo", "getMe", "getMe"]);
});
