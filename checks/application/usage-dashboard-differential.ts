import assert from "node:assert/strict";
import test from "node:test";

/**
 * The usage dashboard, legacy against typed, on shared fixtures.
 *
 * `src/usage/usage-dashboard-text.ts` replaces the frozen
 * `src/telegram-stats.js` for `/stats` and `npm run usage:dashboard`. Both
 * sides get the same input here, and the text or the error, the repository
 * query and the Telegram call must be equal.
 */

import * as legacy from "../../src/telegram-stats.js";
import type { LegacyPersistenceFacade } from "../../src/persistence/legacy-persistence.facade.js";
import { TelegramLegacyStatsGateway } from "../../src/telegram/transport/telegram-legacy-feature.gateways.js";
import * as typed from "../../src/usage/usage-dashboard-text.js";

type Row = Record<string, unknown>;
type Screen = {
  renderUsageDashboard(dashboard: unknown, options?: { timeZone?: string }): string;
  showUsageDashboard(input: unknown): Promise<unknown>;
};
const LEGACY = legacy as unknown as Screen;
const TYPED = typed as unknown as Screen;

const SUMMARY: Row = {
  request_count: 12,
  input_tokens: 1234567,
  cached_input_tokens: 2000,
  output_tokens: 1000,
  reasoning_tokens: 300,
  web_search_calls: 2,
  priced_request_count: 12,
  estimated_cost_usd: "0.05550000",
  published_post_count: 1,
};
const POST: Row = {
  telegram_message_id: 42,
  published_at: "2026-08-07T10:00:00.000Z",
  editor_name: "Михаил Онест",
  usage_request_count: 2,
  estimated_cost_usd: "0.00550000",
};

const DASHBOARDS: Record<string, unknown> = {
  "a normal day": { summary: SUMMARY, posts: [POST] },
  "numbers as strings": {
    summary: { ...SUMMARY, request_count: "12", input_tokens: "1234567", published_post_count: "1" },
    posts: [{ ...POST, telegram_message_id: "42", usage_request_count: "2" }],
  },
  "some requests without a price": { summary: { ...SUMMARY, priced_request_count: 3 }, posts: [POST] },
  "more posts than listed": { summary: { ...SUMMARY, published_post_count: 7 }, posts: [POST, POST] },
  "a count below the list": { summary: { ...SUMMARY, published_post_count: 0 }, posts: [POST] },
  "no post count": { summary: { ...SUMMARY, published_post_count: null }, posts: [POST, POST] },
  "a post without usage": { summary: SUMMARY, posts: [{ ...POST, usage_request_count: 0 }] },
  "a post without a time": { summary: SUMMARY, posts: [{ ...POST, published_at: null }] },
  "a post with an empty row": { summary: SUMMARY, posts: [{}] },
  "a post with a broken time": { summary: SUMMARY, posts: [{ ...POST, published_at: "soon" }] },
  "a post in winter time": { summary: SUMMARY, posts: [{ ...POST, published_at: "2026-12-07T23:30:00Z" }] },
  "requests but no posts": { summary: { ...SUMMARY, published_post_count: 0 }, posts: [] },
  "nothing today": { summary: { ...SUMMARY, request_count: 0, priced_request_count: 0 }, posts: [] },
  "unusable numbers": {
    summary: { request_count: "many", input_tokens: Infinity, estimated_cost_usd: Number.NaN },
    posts: [],
  },
  "a cost on the rounding border": { summary: { ...SUMMARY, estimated_cost_usd: 0.01 }, posts: [] },
  "a negative cost": { summary: { ...SUMMARY, estimated_cost_usd: -1 }, posts: [] },
  empty: {},
  null: null,
  undefined: undefined,
};
const OPTIONS = [undefined, {}, { timeZone: "Europe/Madrid" }, { timeZone: "Asia/Tokyo" }, { timeZone: "Mars/Base" }];

function outcome(run: () => string): Row {
  try {
    return { text: run() };
  } catch (error) {
    return { name: (error as Error).name, message: (error as Error).message };
  }
}

test("the text is equal for every dashboard and time zone", () => {
  const outcomes: Row[] = [];
  for (const [name, dashboard] of Object.entries(DASHBOARDS)) {
    for (const options of OPTIONS) {
      const label = `${name}, ${JSON.stringify(options)}`;
      const expected = outcome(() => LEGACY.renderUsageDashboard(dashboard, options));
      assert.deepEqual(outcome(() => TYPED.renderUsageDashboard(dashboard, options)), expected, label);
      outcomes.push(expected);
    }
  }
  // The fixtures must reach each branch, or equal outputs prove little.
  for (const expected of [
    /Priced requests: 3\/12/, /Latest 2 post costs:/, /not tracked/, /· unknown ·/, /· 12:00 ·/,
    /· 19:00 ·/, /No API usage has been recorded today\./, /\$0\.005500/, /\$0\.0100/,
  ]) {
    assert.ok(outcomes.some(({ text }) => expected.test(String(text))), String(expected));
  }
  assert.ok(outcomes.some(({ name }) => name === "RangeError"));
});

test("showing it makes the same query and the same call, also when one fails", async () => {
  const flow = async (screen: Screen, fail: string | null, extra: Row) => {
    const calls: unknown[] = [];
    const dashboard = DASHBOARDS["a normal day"];
    const step = (name: string, args: unknown[]) => {
      calls.push([name, ...args]);
      if (fail === name) throw new Error(`${name} failed`);
    };
    const run = screen.showUsageDashboard({
      token: "token",
      channelId: "@channel",
      chatId: 9,
      repository: {
        async getDailyUsageDashboard(...args: unknown[]) {
          step("query", args);
          return dashboard;
        },
      },
      callTelegram: async (...args: unknown[]) => step("telegram", args),
      now: () => new Date("2026-08-07T14:00:00.000Z"),
      ...extra,
    });
    const result = await run.then(
      (value) => ({ sameObject: value === dashboard }),
      (error: Error) => ({ message: error.message }),
    );
    return { calls, result };
  };
  for (const fail of [null, "query", "telegram"]) {
    for (const extra of [{}, { timeZone: "Asia/Tokyo" }]) {
      const expected = await flow(LEGACY, fail, extra);
      assert.deepEqual(await flow(TYPED, fail, extra), expected, `${fail}, ${JSON.stringify(extra)}`);
      assert.equal(expected.calls.length, fail === "query" ? 1 : 2);
    }
  }
});

// The gateway casts its repository, so a mismatch with the real facade would
// compile silently there. It fails `npm run typecheck` here instead.
type FacadeFits = LegacyPersistenceFacade extends typed.UsageDashboardSource ? true : false;
const facadeFits: FacadeFits = true;

test("the /stats gateway sends the real text to the chat that asked", async () => {
  assert.equal(facadeFits, true);
  const calls: unknown[][] = [];
  const dashboard = DASHBOARDS["a normal day"];
  const gateway = new TelegramLegacyStatsGateway(
    "token",
    "@channel",
    {
      async getDailyUsageDashboard(input: Row) {
        calls.push(["query", input]);
        return dashboard;
      },
    },
    async (_token, method, payload) => {
      calls.push([method, payload]);
      return {};
    },
    undefined,
    () => new Date("2026-08-07T14:00:00.000Z"),
  );
  const result = await gateway.execute({
    updateId: 1, updateKind: "stats_command", channelId: "@channel", actorId: 5, chatId: 9,
    chatType: "private", route: { kind: "stats" },
  });
  assert.deepEqual(result, { status: "stats_ready", dashboard });
  assert.deepEqual(calls, [
    ["query", { channelId: "@channel", now: "2026-08-07T14:00:00.000Z", timeZone: "Europe/Madrid" }],
    ["sendMessage", { chat_id: 9, text: LEGACY.renderUsageDashboard(dashboard) }],
  ]);
});
