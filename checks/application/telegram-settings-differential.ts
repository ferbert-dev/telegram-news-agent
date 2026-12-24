import assert from "node:assert/strict";
import test from "node:test";

/**
 * The `/settings` screen, legacy against typed, on shared fixtures.
 *
 * `src/telegram/transport/telegram-settings.ts` replaces the frozen
 * `src/telegram-settings.js` for every typed importer. Both sides run the same
 * input here, and everything observable must be equal: the returned value or
 * the error, and the exact sequence of repository and Telegram calls with
 * their payloads. Buttons already sent to a chat keep their encoded data, so a
 * change in encoding would break menus that are open during a release.
 */

import * as legacy from "../../src/telegram-settings.js";
import * as typed from "../../src/telegram/transport/telegram-settings.js";
import type { LegacyPersistenceFacade } from "../../src/persistence/legacy-persistence.facade.js";
import { TelegramLegacySettingsGateway } from "../../src/telegram/transport/telegram-legacy-feature.gateways.js";
import { LANGUAGE_OPTIONS, TOPIC_PRESETS } from "../../src/settings/domain/news-settings.js";

type Row = Record<string, unknown>;
type Screen = {
  createSettingsCallback(action: unknown, value: unknown, version: unknown): string;
  parseSettingsCallback(data: unknown): { action: string; value: unknown; version: number } | null;
  renderSettingsText(row: Row, options?: { timeZone?: string }): string;
  renderAppliedSettingsText(row: Row, options?: { timeZone?: string }): string;
  renderSettingsKeyboard(row: Row, page?: string): { callback_data: string }[][];
  showSettings(input: unknown): Promise<unknown>;
  handleSettingsCallback(callback: unknown, parsed: unknown, context: unknown): Promise<unknown>;
  handleSettingsInput(message: unknown, context: unknown): Promise<unknown>;
};
const LEGACY = legacy as unknown as Screen;
const TYPED = typed as unknown as Screen;

const PAGES = [
  "home", "language", "topics", "custom", "approval", "automatic", "frequency", "quiet", "excluded",
];
const ALL_TOPICS = Object.keys(TOPIC_PRESETS);

const ROW: Row = {
  telegram_channel_id: "@channel",
  review_chat_id: 9,
  schedule_interval_minutes: null,
  language_code: "en",
  topic_codes: ["world", "science"],
  custom_topics: [],
  excluded_topic_codes: ["war_conflict"],
  approval_policy: "manual",
  quiet_hours_enabled: true,
  next_run_at: null,
  version: 3,
};

const ROWS: Record<string, Row> = {
  base: ROW,
  "every option changed": {
    ...ROW,
    schedule_interval_minutes: 180,
    language_code: "uk",
    topic_codes: ALL_TOPICS,
    custom_topics: ["marine biology", "Морська біологія"],
    excluded_topic_codes: [],
    approval_policy: "automatic",
    quiet_hours_enabled: false,
    next_run_at: "2026-08-07T14:30:00.000Z",
    version: "17",
  },
  "camelCase row": {
    channelId: "@channel",
    reviewChatId: 9,
    scheduleIntervalMinutes: 60,
    languageCode: "de",
    topicCodes: ["ai"],
    customTopics: ["chess"],
    excludedTopicCodes: ["war_conflict"],
    approvalPolicy: "automatic",
    quietHoursEnabled: false,
    nextRunAt: new Date("2026-12-24T21:00:00Z"),
    lastRunStatus: "published",
    scheduleDraftId: "draft",
    version: 4,
  },
  "defaults only": { version: 1 },
  "null columns beside camelCase": {
    ...ROW, language_code: null, languageCode: "uk", topic_codes: null, topicCodes: ["ai"],
    quiet_hours_enabled: null, quietHoursEnabled: false,
  },
  "unknown codes": {
    ...ROW, language_code: "fr", topic_codes: ["nope"], excluded_topic_codes: ["other"],
    schedule_interval_minutes: 90, next_run_at: "not a date",
  },
  "one custom topic only": { ...ROW, topic_codes: [], custom_topics: ["chess"] },
  "one preset topic only": { ...ROW, topic_codes: ["ai"] },
  "five custom topics": { ...ROW, custom_topics: ["a1", "a2", "a3", "a4", "a5"] },
  "twelve topics": { ...ROW, topic_codes: ALL_TOPICS.slice(0, 8), custom_topics: ["a1", "a2", "a3", "a4"] },
  "eleven topics": { ...ROW, topic_codes: ALL_TOPICS.slice(0, 8), custom_topics: ["a1", "a2", "a3"] },
  "unresolved publication": {
    ...ROW, last_run_status: "publication_unresolved", schedule_draft_id: "draft-1",
  },
  "unresolved without a draft": { ...ROW, last_run_status: "publication_unresolved" },
};
for (const minutes of [60, 180, 360, 720, 1440]) {
  ROWS[`every ${minutes} minutes`] = { ...ROW, schedule_interval_minutes: minutes };
}

type Attempt = { returned: unknown } | { threw: string; message: string };

async function attempt(run: () => unknown): Promise<Attempt> {
  try {
    return { returned: await run() };
  } catch (error) {
    if (!(error instanceof Error)) return { threw: typeof error, message: String(error) };
    return { threw: error.constructor.name, message: error.message };
  }
}

async function same(name: string, run: (screen: Screen) => unknown): Promise<Attempt> {
  const expected = await attempt(() => run(LEGACY));
  assert.deepStrictEqual(await attempt(() => run(TYPED)), expected, name);
  return expected;
}

test("buttons are encoded the same, and the same input is refused", async () => {
  const actions = [
    "view", "language", "topic_add", "topic_remove", "topics_all", "custom_prompt", "custom_clear",
    "approval", "interval", "quiet", "excluded_toggle", "status", "unknown",
  ];
  const values = [
    ...PAGES, ...Object.keys(LANGUAGE_OPTIONS), ...ALL_TOPICS,
    "all", "set", "manual", "automatic", "enabled", "disabled", "war_conflict", "applied",
    0, 5, 90, 60, 180, 360, 720, 1440, "180", "", "nope", null, undefined,
  ];
  const versions = [1, 3, Number.MAX_SAFE_INTEGER, 0, -1, 1.5, "3", undefined];
  let encoded = 0;
  for (const action of actions) {
    for (const value of values) {
      for (const version of versions) {
        const result = await same(`${action}/${value}/${version}`, (screen) =>
          screen.createSettingsCallback(action, value, version));
        if ("returned" in result) encoded += 1;
      }
    }
  }
  assert.ok(encoded > 100);
});

test("button data is decoded the same, including malformed data", async () => {
  const codes = ["v", "l", "ta", "tr", "tb", "cp", "cc", "a", "i", "q", "x", "s", "z", ""];
  const values = [
    ...PAGES, ...Object.keys(LANGUAGE_OPTIONS), ...ALL_TOPICS,
    "all", "set", "m", "a", "e", "d", "w", "ok", "0", "5", "90", "60", "180", "360", "720", "1440",
    "", " ", "1e2", "0x3c", "nope",
  ];
  const versions = ["1", "3", "007", "0", "-1", "1.5", "", "x", "999999999999999", "1000000000000000", "9999999999999999"];
  let decoded = 0;
  for (const code of codes) {
    for (const value of values) {
      for (const version of versions) {
        const data = `cfg:${code}:${value}:${version}`;
        const result = await same(data, (screen) => screen.parseSettingsCallback(data));
        if ("returned" in result && result.returned) decoded += 1;
      }
    }
  }
  assert.ok(decoded > 100);
  for (const data of [
    undefined, null, 7, {}, "", "cfg", "cfg:", "cfg:v:home", "cfg:v:home:3:4", "lab:v:home:3",
    "CFG:v:home:3", `cfg:l:en:${"9".repeat(70)}`, `cfg:${"я".repeat(31)}:a:1`,
  ]) {
    await same(String(data), (screen) => screen.parseSettingsCallback(data));
  }
});

test("every page and summary renders the same for every row", async () => {
  for (const [name, row] of Object.entries(ROWS)) {
    for (const page of [undefined, ...PAGES, "nope"]) {
      await same(`${name}: ${page}`, (screen) => screen.renderSettingsKeyboard(row, page));
    }
    for (const options of [undefined, {}, { timeZone: "UTC" }, { timeZone: "No/Where" }]) {
      await same(`${name}: text`, (screen) => screen.renderSettingsText(row, options));
      await same(`${name}: applied text`, (screen) => screen.renderAppliedSettingsText(row, options));
    }
  }
  await same("a row without a version", (screen) => screen.renderSettingsKeyboard({}));
});

type Faults = {
  row?: Row | null;
  stale?: boolean | "once";
  draftStatus?: string;
  binding?: unknown;
  fail?: Record<string, unknown>;
};

/** Records every call in order; the row reacts to a save the way the database does. */
function rig(faults: Faults) {
  const calls: unknown[] = [];
  let row = faults.row === undefined ? ROW : faults.row;
  let updates = 0;
  const record = (name: string, payload: unknown) => {
    calls.push([name, structuredClone(payload)]);
    if (faults.fail && name in faults.fail) throw faults.fail[name];
  };
  const save = (changes: Row) => {
    updates += 1;
    if (faults.stale === true || (faults.stale === "once" && updates === 1)) return null;
    row = { ...row, ...changes, version: Number(row?.version) + 1 };
    return row;
  };
  const repository = {
    async getOrCreateNewsSettings(input: unknown) { record("getOrCreate", input); return row; },
    async getNewsSettings(input: unknown) { record("get", input); return row; },
    async updateNewsSettings(input: Row) {
      record("update", input);
      return save({
        schedule_interval_minutes: input.scheduleIntervalMinutes,
        language_code: input.languageCode,
        topic_codes: input.topicCodes,
        custom_topics: input.customTopics,
        approval_policy: input.approvalPolicy,
        quiet_hours_enabled: input.quietHoursEnabled,
      });
    },
    async updateNewsExcludedTopics(input: Row) {
      record("updateExcluded", input);
      return save({ excluded_topic_codes: input.excludedTopicCodes });
    },
    async beginTelegramSettingsInput(input: unknown) { record("beginInput", input); },
    async consumeTelegramSettingsInput(input: unknown) {
      record("consumeInput", input);
      return "binding" in faults ? faults.binding : { id: "binding" };
    },
    async getDraft(input: unknown) { record("getDraft", input); return { status: faults.draftStatus }; },
  };
  const callTelegram = async (token: string, method: string, payload: unknown) => {
    record(method, { token, payload });
    return { message_id: 88 };
  };
  return {
    calls,
    context: {
      token: "token", channelId: "@channel", userId: 5, repository, callTelegram,
      now: () => new Date("2026-08-07T08:00:00Z"),
    },
  };
}

async function sameFlow(
  name: string,
  faults: Faults,
  run: (screen: Screen, context: ReturnType<typeof rig>["context"]) => Promise<unknown>,
): Promise<{ result: Attempt; calls: unknown[] }> {
  const play = async (screen: Screen) => {
    const { calls, context } = rig(faults);
    return { result: await attempt(() => run(screen, context)), calls };
  };
  const expected = await play(LEGACY);
  assert.deepStrictEqual(await play(TYPED), expected, name);
  return expected;
}

const CALLBACK = { id: "cb", from: { id: 5 }, message: { message_id: 77, chat: { id: 9, type: "private" } } };

/** Every decoded button the screen can produce, plus one of an unknown kind. */
const TAPS: ({ action: string; value: unknown; version: number } | null)[] = [
  null,
  { action: "unknown", value: "x", version: 3 },
  ...PAGES.map((value) => ({ action: "view", value, version: 3 })),
  ...Object.keys(LANGUAGE_OPTIONS).map((value) => ({ action: "language", value, version: 3 })),
  ...["ai", "world", "society"].flatMap((value) => [
    { action: "topic_add", value, version: 3 },
    { action: "topic_remove", value, version: 3 },
  ]),
  { action: "topics_all", value: "all", version: 3 },
  { action: "custom_prompt", value: "set", version: 3 },
  { action: "custom_clear", value: "all", version: 3 },
  { action: "approval", value: "manual", version: 3 },
  { action: "approval", value: "automatic", version: 3 },
  ...[0, 60, 180, 360, 720, 1440].map((value) => ({ action: "interval", value, version: 3 })),
  { action: "quiet", value: "enabled", version: 3 },
  { action: "quiet", value: "disabled", version: 2 },
  { action: "excluded_toggle", value: "war_conflict", version: 3 },
  { action: "status", value: "applied", version: 3 },
];

test("every tap makes the same calls and gives the same answer", async () => {
  const outcomes = new Set<string>();
  const faults: Faults[] = [
    ...Object.values(ROWS).map((row) => ({ row, draftStatus: "publishing" })),
    { row: ROWS["unresolved publication"], draftStatus: "approved" },
    { row: ROWS["unresolved publication"], draftStatus: "published" },
    { row: null },
    { stale: true },
    { fail: { editMessageText: new Error("Bad Request: message is not modified") } },
    { fail: { editMessageText: new Error("Bad Request: Message Is Not Modified") } },
    { fail: { editMessageText: new Error("Bad Request: chat not found") } },
    { fail: { editMessageText: null } },
    { fail: { sendMessage: new Error("blocked") } },
    { fail: { answerCallbackQuery: new Error("query is too old") } },
    { fail: { get: new Error("database is down"), answerCallbackQuery: new Error("query is too old") } },
    { fail: { update: new Error("database is down"), updateExcluded: new Error("database is down") } },
    { fail: { beginInput: new Error("database is down") } },
  ];
  for (const [index, fault] of faults.entries()) {
    for (const tap of TAPS) {
      const { result } = await sameFlow(
        `fault ${index}, tap ${JSON.stringify(tap)}`, fault,
        (screen, context) => screen.handleSettingsCallback(CALLBACK, tap, context),
      );
      outcomes.add("returned" in result
        ? (result.returned as { auditResult: string }).auditResult
        : result.message);
    }
  }
  // The fixtures must reach the refusals, not only the happy path.
  for (const expected of [
    /malformed/, /no configuration row/, /closed the settings menu/, /custom-topic limit/,
    /Custom topic rejected because the topic limit/, /Started a bound/, /stale excluded topic/,
    /Updated excluded/, /Preset topic rejected/, /final topic/, /Broad mix rejected/,
    /final custom topic/, /publication remained unresolved/, /stale settings/, /chat not found/,
    /too old/, /database is down/,
  ]) {
    assert.ok([...outcomes].some((outcome) => expected.test(outcome)), String(expected));
  }
});

test("a typed topic is checked, bound, retried once and saved the same way", async () => {
  const outcomes = new Set<string>();
  const texts = ["  marine   biology ", "chess", "x", "https://example.com", "<b>", "y".repeat(81)];
  const faults: Faults[] = [
    ...Object.values(ROWS).map((row) => ({ row })),
    { row: null },
    { binding: null },
    { stale: "once" },
    { stale: true },
    { fail: { sendMessage: new Error("blocked") } },
    { fail: { update: new Error("database is down") } },
  ];
  for (const [index, fault] of faults.entries()) {
    for (const text of texts) {
      const { result, calls } = await sameFlow(`fault ${index}, text ${text}`, fault, (screen, context) =>
        screen.handleSettingsInput(
          { text, chat: { id: 9, type: "private" }, reply_to_message: { message_id: 88 } }, context,
        ));
      outcomes.add("returned" in result
        ? (result.returned as { auditResult: string }).auditResult
        : result.message);
      if (fault.stale === "once" && text === "chess") {
        assert.equal(calls.filter((call) => (call as [string])[0] === "update").length, 2);
      }
    }
  }
  for (const expected of [
    /Rejected invalid/, /expired or mismatched/, /topic limit was reached/, /changed repeatedly/,
    /Saved custom topic marine biology/, /blocked/,
  ]) {
    assert.ok([...outcomes].some((outcome) => expected.test(outcome)), String(expected));
  }
});

test("opening the screen makes the same calls", async () => {
  for (const [name, row] of Object.entries(ROWS)) {
    await sameFlow(name, { row }, (screen, context) => screen.showSettings({ ...context, chatId: 9 }));
  }
  await sameFlow("send fails", { fail: { sendMessage: new Error("blocked") } }, (screen, context) =>
    screen.showSettings({ ...context, chatId: 9 }));
});

// The gateway casts its repository, so a mismatch with the real facade would
// compile silently there. It fails `npm run typecheck` here instead.
type FacadeFits = LegacyPersistenceFacade extends typed.TelegramSettingsRepository ? true : false;
const facadeFits: FacadeFits = true;

test("the gateway hands the real screen the reply it was bound to, on the real clock", async () => {
  assert.equal(facadeFits, true);
  const { calls, context } = rig({});
  const gateway = new TelegramLegacySettingsGateway(
    "token", "@channel", context.repository, context.callTelegram,
  );
  const request = {
    updateId: 1, updateKind: "settings", channelId: "@channel", actorId: 5, chatId: 9,
    chatType: "private" as const,
  };
  const payloadOf = (name: string) =>
    (calls.find((call) => (call as [string])[0] === name) as [string, Row])[1];

  const before = Date.now();
  await gateway.execute({
    ...request,
    route: {
      kind: "settings", action: "callback",
      payload: {
        callbackId: "cb", messageId: 77, action: { action: "custom_prompt", value: "set", version: 3 },
      },
    },
  });
  const after = Date.now();
  const { expiresAt, ...binding } = payloadOf("beginInput");
  assert.deepEqual(binding, { controlChatId: 9, requestedBy: 5, promptMessageId: 88 });
  const expiry = Date.parse(String(expiresAt)) - 15 * 60 * 1000;
  assert.ok(expiry >= before && expiry <= after, String(expiresAt));

  await gateway.execute({
    ...request,
    route: { kind: "settings", action: "input", payload: { text: "chess", replyToMessageId: 13 } },
  });
  assert.deepEqual(payloadOf("consumeInput"), {
    controlChatId: 9, requestedBy: 5, promptMessageId: 13,
  });
  assert.deepEqual(payloadOf("update").customTopics, ["chess"]);
});
