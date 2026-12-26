import assert from "node:assert/strict";
import test from "node:test";

import * as legacy from "../../src/telegram.js";
import * as typed from "../../src/telegram/transport/telegram-bot-api.client.js";
import { LegacyEditorialPublicationGateway } from "../../src/editorial/legacy-editorial-publication.gateway.js";
import { PublicationDeliveryError } from "../../src/editorial/editorial-application.contracts.js";

/**
 * Runs the frozen `src/telegram.js` beside its typed version: same request, same
 * result, same error. The publication gateway decides from that error if a failed
 * post is "rejected" or left for a person to reconcile; the last test covers it.
 */
type Fetch = typeof fetch;
type Seen = { url: unknown; init: unknown };

function describe(error: unknown, ErrorClass: new (...args: never[]) => Error) {
  const { name, message, cause, status, errorCode } = error as Error & Record<string, unknown>;
  return { refused: error instanceof ErrorClass, name, message, cause, status, errorCode };
}

async function run(
  module: typeof legacy | typeof typed,
  fetchImpl: Fetch,
  body: unknown,
  signal?: AbortSignal,
) {
  const seen: Seen[] = [];
  const recording = (async (url: unknown, init: unknown) => {
    seen.push({ url, init });
    return fetchImpl(url as string, init as RequestInit);
  }) as Fetch;
  try {
    const value = await (module.callTelegram as typeof typed.callTelegram)(
      "123:secret", "sendMessage", body, { signal, fetchImpl: recording },
    );
    return { seen, value };
  } catch (error) {
    return { seen, error: describe(error, module.TelegramError) };
  }
}

const NETWORK_FAULT = new TypeError("fetch failed");
const json = (status: number, body: unknown): Fetch =>
  (async () => new Response(JSON.stringify(body), { status })) as Fetch;

const ANSWERS: Record<string, Fetch> = {
  "a result": json(200, { ok: true, result: { message_id: 5, date: 1 } }),
  "a false result": json(200, { ok: true, result: false }),
  "no result": json(200, { ok: true }),
  "a refusal": json(403, { ok: false, error_code: 403, description: "Forbidden" }),
  "a conflict": json(409, { ok: false, error_code: 409, description: "Conflict" }),
  "a rate limit": json(429, { ok: false, error_code: 429, description: "retry after 7" }),
  "a code unlike the status": json(400, { ok: false, error_code: 0, description: "" }),
  "a refusal with status 200": json(200, { ok: false, description: "no" }),
  "a server error": json(500, { ok: false, error_code: 500, description: "Internal" }),
  "ok with an error status": json(500, { ok: true, result: 1 }),
  "null fields": json(502, { ok: false, error_code: null, description: null }),
  "a null body": json(200, null),
  "a page that is not JSON": (async () => new Response("<html>", { status: 502 })) as Fetch,
  "a cut-off answer": (async () => new Response('{"ok":tr', { status: 200 })) as Fetch,
  "a network fault": (async () => { throw NETWORK_FAULT; }) as Fetch,
};

for (const [name, fetchImpl] of Object.entries(ANSWERS)) {
  test(`${name} is reported as legacy reports it`, async () => {
    const { signal } = new AbortController();
    for (const body of [{}, { chat_id: "@channel", text: "Привіт 🚀" }, undefined]) {
      const actual = await run(typed, fetchImpl, body, signal);
      assert.deepEqual(actual, await run(legacy, fetchImpl, body, signal));
      assert.equal(actual.seen.length, 1);
      assert.equal((actual.seen[0].init as RequestInit).signal, signal);
    }
  });
}

test("a failed request does not show the token", async () => {
  const { error } = await run(typed, ANSWERS["a network fault"], {});
  assert.equal(error?.refused, false);
  assert.equal(error?.message.includes("secret"), false);
});

function outcome(call: () => unknown) {
  try {
    return { value: call() };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

test("messages are checked, trimmed and bolded as legacy does it", () => {
  const max = typed.TELEGRAM_MESSAGE_MAX_LENGTH;
  assert.equal(max, legacy.TELEGRAM_MESSAGE_MAX_LENGTH);
  const texts: unknown[] = [
    undefined, null, 7, {}, "", " \n\t ", "Title", "  Title  ", "Title\nBody", "Title\r\nBody",
    "\n\nTitle\nBody", "🚀 Новина\n\nТекст", "Title \nBody", "Title\r\r\nBody", "Title\rBody",
    "a".repeat(max), "a".repeat(max + 1), ` ${"a".repeat(max)}`, "🚀".repeat(max / 2),
  ];
  for (const text of texts) {
    for (const name of ["validateMessage", "boldArticleTitleEntities"] as const) {
      assert.deepEqual(
        outcome(() => typed[name](text as string)),
        outcome(() => legacy[name](text as string)),
        `${name} ${String(text).slice(0, 30)}`,
      );
    }
  }
});

test("the bot configuration is read as legacy reads it", (t) => {
  const names = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHANNEL_ID"] as const;
  const before = names.map((name) => process.env[name]);
  const set = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  t.after(() => names.forEach((name, index) => set(name, before[index])));
  for (const token of [undefined, "", "  ", " 1:a "]) {
    for (const channel of [undefined, "", "  ", " @c "]) {
      set(names[0], token);
      set(names[1], channel);
      assert.deepEqual(outcome(typed.getTelegramConfig), outcome(legacy.getTelegramConfig));
    }
  }
});

// Through the real caller, not a thrown fake: the gateway recognises a refusal by
// its class, and would miss one if it and the caller used different classes.
test("publishing tells a refusal from an uncertain send", async (t) => {
  const gateway = new LegacyEditorialPublicationGateway({ token: "123:secret" });
  const publish = () => gateway.publish({
    channelId: "@channel", text: "Title\nBody", disableNotification: false,
  } as Parameters<typeof gateway.publish>[0]);

  t.mock.method(globalThis, "fetch", ANSWERS["a refusal"]);
  await assert.rejects(publish(), (error: unknown) =>
    error instanceof PublicationDeliveryError && error.outcome === "rejected");

  // Telegram may have sent the post in each of these. "Rejected" would send it twice.
  const uncertain = [
    "a network fault", "a cut-off answer", "a page that is not JSON", "a null body",
    "ok with an error status", "a server error",
  ];
  for (const name of uncertain) {
    t.mock.method(globalThis, "fetch", ANSWERS[name]);
    await assert.rejects(publish(), (error: unknown) =>
      error instanceof Error && !(error instanceof PublicationDeliveryError), name);
  }
});
