import assert from "node:assert/strict";
import test from "node:test";

import * as legacy from "../../src/telegram-polling.js";
import * as typed from "../../src/telegram/transport/telegram-polling-mode.js";

type Implementation = typeof typed;
const old = legacy as unknown as Implementation;

/** What a caller can observe: the result, or the error's class and text. */
async function outcome(run: () => unknown): Promise<unknown> {
  try {
    return { value: await run() };
  } catch (error) {
    assert.ok(error instanceof Error);
    return { error: error.constructor.name, message: error.message };
  }
}

const MODES = [undefined, "", "  ", "polling", " Polling\n", "webhook", "polling,webhook"];
const MIGRATE = [undefined, "", "true", " TRUE ", "false", "1", "yes"];

test("the start-up mode is read as the legacy runtime reads it", async () => {
  for (const mode of MODES) {
    for (const migrate of MIGRATE) {
      const env = {
        ...(mode === undefined ? {} : { TELEGRAM_UPDATE_MODE: mode }),
        ...(migrate === undefined ? {} : { TELEGRAM_POLLING_MIGRATE_WEBHOOK: migrate }),
      };
      assert.deepEqual(
        await outcome(() => typed.getPollingConfig(env)),
        await outcome(() => old.getPollingConfig(env)),
        JSON.stringify(env),
      );
    }
  }
  assert.deepEqual(
    typed.getPollingConfig({ TELEGRAM_UPDATE_MODE: " Polling\n", TELEGRAM_POLLING_MIGRATE_WEBHOOK: " TRUE " }),
    { migrateWebhook: true },
  );
  assert.throws(() => typed.getPollingConfig({}), /UPDATE_MODE=polling is required/);
});

const HOOK = { url: "https://example.test/hook" };
const ANSWERS: [string, unknown][] = [
  ["no answer body", undefined],
  ["null", null],
  ["no url", {}],
  ["an empty url", { url: "" }],
  ["a webhook", HOOK],
];

async function drive(
  implementation: Implementation,
  answer: unknown,
  migrateWebhook: boolean,
  failing?: string,
) {
  const calls: unknown[] = [];
  const result = await outcome(() =>
    implementation.ensurePollingMode({
      token: "token",
      migrateWebhook,
      callTelegram: async (...args) => {
        calls.push(args);
        if (args[1] === failing) throw new TypeError(`${failing} failed`);
        return args[1] === "getWebhookInfo" ? answer : true;
      },
    }),
  );
  return { result, calls };
}

test("a webhook is found, refused and removed as the legacy runtime does it", async () => {
  for (const [name, answer] of ANSWERS) {
    for (const migrateWebhook of [false, true]) {
      for (const failing of [undefined, "getWebhookInfo", "deleteWebhook"]) {
        assert.deepEqual(
          await drive(typed, answer, migrateWebhook, failing),
          await drive(old, answer, migrateWebhook, failing),
          `${name}, migrate ${migrateWebhook}, failing ${failing}`,
        );
      }
    }
  }
});

test("a webhook is removed only on the explicit setting, and keeps waiting updates", async () => {
  const refused = await drive(typed, HOOK, false);
  assert.match(JSON.stringify(refused.result), /webhook is configured/);
  assert.deepEqual(refused.calls, [["token", "getWebhookInfo", {}]]);

  assert.deepEqual((await drive(typed, HOOK, true)).calls, [
    ["token", "getWebhookInfo", {}],
    ["token", "deleteWebhook", { drop_pending_updates: false }],
  ]);
});
