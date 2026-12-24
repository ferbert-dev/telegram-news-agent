import "reflect-metadata";

import assert from "node:assert/strict";
import test from "node:test";

import { PanelReleaseGateway } from "../../src/composition/panel-release.gateway.js";
import { TOPIC_PRESETS } from "../../src/settings/domain/news-settings.js";
import type { NewsSettingsRow } from "../../src/settings/settings.contracts.js";
import { HandleTelegramPanelUseCase } from "../../src/telegram/application/handle-telegram-panel.use-case.js";
import { RunTelegramNewsUseCase } from "../../src/telegram/application/run-telegram-news.use-case.js";
import type { TelegramControlRequest } from "../../src/telegram/telegram-application.contracts.js";
import { TelegramControlError } from "../../src/telegram/telegram-application.contracts.js";
import {
  TELEGRAM_PANEL_PAGES,
  type TelegramPanelAction,
  type TelegramPanelView,
} from "../../src/telegram/telegram-panel.contracts.js";
import { registerBotCommands } from "../../src/telegram/transport/telegram-bot-commands.js";
import { parseTelegramControlUpdate } from "../../src/telegram/transport/telegram-control-update.parser.js";
import {
  encodePanelCallback,
  parsePanelCallback,
} from "../../src/telegram/transport/telegram-panel.callback.js";
import { TelegramPanelGateway } from "../../src/telegram/transport/telegram-panel.gateway.js";
import { renderTelegramPanel } from "../../src/telegram/transport/telegram-panel.renderer.js";

const NOW = new Date("2026-12-24T09:00:00.000Z");
const SESSION = "a".repeat(48);
const REVIEW = { sessionId: SESSION, previewMessageId: 55, body: "Заголовок черновика\n\nТекст.", waiting: 2 };

const SETTINGS = {
  telegram_channel_id: "@channel",
  review_chat_id: 7001,
  schedule_interval_minutes: 720,
  language_code: "uk",
  topic_codes: ["ai", "science"],
  custom_topics: ["marine biology"],
  excluded_topic_codes: ["war_conflict"],
  approval_policy: "manual",
  quiet_hours_enabled: true,
  next_run_at: "2026-12-24T19:30:00.000Z",
  last_run_status: "published",
  version: 7,
} as unknown as NewsSettingsRow;

const USAGE = {
  summary: {
    request_count: 4,
    priced_request_count: 3,
    estimated_cost_usd: "0.0812",
    published_post_count: 1,
  },
  posts: [
    {
      telegram_message_id: 90,
      published_at: "2026-12-24T07:26:00.000Z",
      usage_request_count: 4,
      estimated_cost_usd: "0.0812",
    },
  ],
  providers: [],
};

function request(action?: TelegramPanelAction): TelegramControlRequest {
  return {
    updateId: 101,
    updateKind: action ? "panel_callback" : "panel_command",
    channelId: "@channel",
    actorId: 9001,
    chatId: 7001,
    chatType: "private",
    route: action
      ? { kind: "panel", action: "callback", payload: { callbackId: "cb", messageId: 12, action } }
      : { kind: "panel", action: "open" },
  };
}

function harness(overrides: {
  settings?: Partial<NewsSettingsRow>;
  stale?: boolean;
  review?: (request: TelegramControlRequest) => Promise<{ status: string; decision?: string }>;
  reviewMessageId?: number | null;
  pending?: typeof REVIEW | null;
  journalDown?: boolean;
  showFails?: boolean;
  draftStatus?: string;
} = {}) {
  const settings = { ...SETTINGS, ...overrides.settings } as NewsSettingsRow;
  const shown: Array<{ messageId?: number; view: TelegramPanelView }> = [];
  const answers: Array<string | undefined> = [];
  const updates: Array<Record<string, unknown>> = [];
  const news: unknown[] = [];
  const update = async (input: object) => {
    updates.push(input as Record<string, unknown>);
    return overrides.stale ? null : settings;
  };
  const useCase = new HandleTelegramPanelUseCase(
    {
      async getNewsSettings() { return settings; },
      async getOrCreateNewsSettings() { throw new Error("looking must not write"); },
      updateNewsSettings: update,
      updateNewsExcludedTopics: update,
    } as never,
    { async execute() { return USAGE; } } as never,
    {
      async findPendingReview() {
        return overrides.pending === undefined ? REVIEW : overrides.pending;
      },
      async findReviewMessageId() {
        return overrides.reviewMessageId === undefined ? 55 : overrides.reviewMessageId;
      },
      async listRecentPosts() {
        return [{ messageId: 90, publishedAt: "2026-12-24T07:26:00.000Z", text: "Пост\n\nТекст" }];
      },
      async listEvents() { return { events: [], total: 0 }; },
      async findDraftStatus() { return overrides.draftStatus ?? null; },
      async countUnresolvedEvents() {
        if (overrides.journalDown) throw new Error("journal down");
        return 2;
      },
    },
    {
      async execute(input, token) {
        news.push([input.route, token]);
        return { status: "research_queued" };
      },
    },
    { execute: overrides.review ?? (async () => { throw new Error("unused review"); }) },
    {
      async show({ messageId, view }) {
        if (overrides.showFails) throw new Error("edit failed");
        shown.push({ messageId, view });
      },
      async answer({ text }) { answers.push(text); },
    },
    { async read() { return { version: "v2.2.0", startedAt: NOW, notes: "Новое" }; } },
    { now: () => NOW },
  );
  return {
    shown, answers, updates, news,
    run: (action?: TelegramPanelAction) => useCase.execute(request(action), "claim"),
  };
}

const buttons = (view: TelegramPanelView) =>
  renderTelegramPanel(view).reply_markup.inline_keyboard.flat();

test("panel callbacks survive a round trip, fit Telegram's limit, and reject anything else", () => {
  const actions: TelegramPanelAction[] = [
    ...TELEGRAM_PANEL_PAGES.map((page) => ({ kind: "view" as const, page })),
    { kind: "search" },
    { kind: "review", decision: "publish", sessionId: SESSION },
    { kind: "review", decision: "reject", sessionId: SESSION },
    { kind: "interval", minutes: 180, version: 7 },
    { kind: "interval", minutes: null, version: 7 },
    { kind: "topic", code: "technology", selected: true, version: 999_999 },
    { kind: "topic", code: "ai", selected: false, version: 7 },
    { kind: "language", code: "de", version: 7 },
    { kind: "approval", policy: "automatic", version: 7 },
    { kind: "approval", policy: "manual", version: 7 },
    { kind: "quiet", enabled: false, version: 7 },
    { kind: "war", excluded: true, version: 7 },
  ];
  for (const action of actions) {
    const data = encodePanelCallback(action);
    assert.ok(Buffer.byteLength(data) <= 64, data);
    assert.deepEqual(parsePanelCallback(data), action);
  }
  for (const data of [
    "pnl:", "pnl:v:nope", "pnl:s:1", "pnl:p:short", "pnl:i:61:7", "pnl:i:060:7",
    "pnl:i:60:0", "pnl:i:60:x", "pnl:ta:constructor:7", "pnl:l:ru:7", "pnl:a:x:7",
    "pnl:q:2:7", "pnl:q:1:7:8", "cfg:v:home:1", `pnl:p:${"a".repeat(64)}`,
  ]) {
    assert.equal(parsePanelCallback(data), null, data);
  }
});

test("the parser routes /panel and its buttons", () => {
  const identity = { botUsername: "honest_bot", botId: 77, channelId: "@channel" };
  const chat = { id: 10, type: "private" as const };
  const opened = parseTelegramControlUpdate(
    { update_id: 1, message: { text: "/panel", from: { id: 9 }, chat } },
    identity,
  );
  assert.equal(opened?.updateKind, "panel_command");
  assert.deepEqual(opened?.route, { kind: "panel", action: "open", malformed: false });
  const tapped = parseTelegramControlUpdate(
    {
      update_id: 2,
      callback_query: { id: "cb", data: "pnl:v:posts", from: { id: 9 }, message: { message_id: 12, chat } },
    },
    identity,
  );
  assert.equal(tapped?.updateKind, "panel_callback");
  assert.deepEqual(tapped?.route, {
    kind: "panel",
    action: "callback",
    payload: { callbackId: "cb", messageId: 12, action: { kind: "view", page: "posts" } },
  });
});

test("every page the panel can show renders with a way back and buttons that parse", async () => {
  for (const page of TELEGRAM_PANEL_PAGES) {
    const panel = harness();
    await panel.run({ kind: "view", page });
    const { view, messageId } = panel.shown[0];
    assert.equal(messageId, 12);
    assert.equal(view.page, page);
    const message = renderTelegramPanel(view);
    assert.doesNotMatch(message.text, /undefined|null|NaN|Invalid/);
    for (const button of buttons(view)) {
      if ("url" in button) assert.match(button.url, /^https:\/\/(t\.me|github\.com)\//);
      else assert.ok(parsePanelCallback(button.callback_data), button.callback_data);
    }
    if (page !== "home") {
      assert.ok(buttons(view).some(({ text }) => text === "‹ Назад" || text === "Отмена"), page);
    }
  }
});

test("/panel sends a new message with the bot's state in plain Russian", async () => {
  const panel = harness();
  assert.deepEqual(await panel.run(), { status: "panel_ready" });
  assert.equal(panel.shown[0].messageId, undefined);
  const { text } = renderTelegramPanel(panel.shown[0].view);
  assert.match(text, /🟢 Бот · работает/);
  assert.match(text, /Последний пост: сегодня, 08:26/);
  assert.match(text, /Следующий поиск: сегодня, 20:30/);
  assert.match(text, /Потрачено на ИИ сегодня: \$0\.08/);
  const labels = buttons(panel.shown[0].view).map((button) => button.text);
  assert.ok(labels.includes("2 · Посты · ждут решения: 2"));
  assert.ok(labels.includes("3 · Ошибки · не исправлено: 2"));
});

test("the panel opens even when the error journal cannot be read", async () => {
  const panel = harness({ journalDown: true });
  await panel.run();
  assert.ok(buttons(panel.shown[0].view).some(({ text }) => text === "3 · Ошибки · нет данных"));
});

test("a search goes through the durable /news queue with this update's claim", async () => {
  const panel = harness();
  await panel.run({ kind: "search" });
  assert.deepEqual(panel.news, [[{ kind: "news" }, "claim"]]);
  assert.match(renderTelegramPanel(panel.shown[0].view).text, /^Поиск начат/);
});

test("a settings tap changes one field, keeps the others and uses the button's version", async () => {
  const panel = harness();
  await panel.run({ kind: "interval", minutes: 180, version: 6 });
  assert.deepEqual(panel.updates, [{
    channelId: "@channel",
    reviewChatId: 7001,
    scheduleIntervalMinutes: 180,
    languageCode: "uk",
    topicCodes: ["ai", "science"],
    customTopics: ["marine biology"],
    approvalPolicy: "manual",
    quietHoursEnabled: true,
    updatedBy: 9001,
    expectedVersion: 6,
  }]);

  const pause = harness();
  await pause.run({ kind: "interval", minutes: null, version: 7 });
  assert.equal(pause.updates[0].scheduleIntervalMinutes, null);
  assert.equal(pause.shown[0].view.page, "home");

  const war = harness();
  await war.run({ kind: "war", excluded: false, version: 7 });
  assert.deepEqual(war.updates[0].excludedTopicCodes, []);
});

test("a stale settings button changes nothing and says so", async () => {
  const panel = harness({ stale: true });
  await panel.run({ kind: "approval", policy: "automatic", version: 3 });
  assert.match(panel.answers[0] ?? "", /уже изменились/);
  assert.match(panel.shown[0].view.notice ?? "", /уже изменились/);
});

test("the last topic stays and a thirteenth is refused, without a write", async () => {
  const last = harness({ settings: { topic_codes: ["ai"], custom_topics: [] } });
  await last.run({ kind: "topic", code: "ai", selected: false, version: 7 });
  assert.deepEqual(last.updates, []);
  assert.equal(last.answers[0], "Нужна хотя бы одна тема.");

  const codes = Object.keys(TOPIC_PRESETS).filter((code) => code !== "ai");
  const full = harness({ settings: { topic_codes: codes, custom_topics: ["a1", "b2", "c3", "d4"] } });
  await full.run({ kind: "topic", code: "ai", selected: true, version: 7 });
  assert.deepEqual(full.updates, []);
});

test("publishing from the panel decides the draft's own review message", async () => {
  const routes: unknown[] = [];
  const panel = harness({
    review: async ({ route }) => {
      routes.push(route);
      return { status: "published" };
    },
  });
  await panel.run({ kind: "review", decision: "publish", sessionId: SESSION });
  assert.deepEqual(routes, [{
    kind: "review", action: "publish", sessionId: SESSION, messageId: 55, callbackId: "cb",
  }]);
  assert.equal(panel.shown[0].view.page, "posts");
  assert.equal(panel.shown[0].view.notice, "✅ Пост опубликован в канале.");
});

test("an unknown, expired, unresolved or failing review is never reported as published", async () => {
  const action = { kind: "review", decision: "publish", sessionId: SESSION } as const;
  const missing = harness({ reviewMessageId: null });
  await missing.run(action);
  assert.match(missing.shown[0].view.notice ?? "", /недоступен/);

  const expired = harness({
    review: async () => { throw new TelegramControlError("invalid_review_session", "expired"); },
  });
  await expired.run(action);
  assert.match(expired.shown[0].view.notice ?? "", /недоступен/);

  const unresolved = harness({
    review: async () => { throw new TelegramControlError("publication_unresolved", "unknown"); },
  });
  await assert.rejects(unresolved.run(action), { code: "publication_unresolved" });
  assert.match(unresolved.shown[0].view.notice ?? "", /не подтвердил/);

  const broken = harness({ review: async () => { throw new Error("database down"); } });
  await assert.rejects(broken.run(action), /database down/);
  assert.match(broken.shown[0].view.notice ?? "", /не подтверждена\. Проверьте канал/);

  // A redraw that fails too must not hide why the publication stopped.
  const both = harness({
    showFails: true,
    review: async () => { throw new TelegramControlError("publication_unresolved", "unknown"); },
  });
  await assert.rejects(both.run(action), { code: "publication_unresolved" });

  const late = harness({
    review: async () => ({ status: "already_decided", decision: "publish" }),
  });
  await late.run({ ...action, decision: "reject" });
  assert.match(late.shown[0].view.notice ?? "", /уже выбрана публикация/);
});

test("the schedule stays paused until an unconfirmed post is reconciled", async () => {
  const settings = {
    schedule_interval_minutes: null,
    last_run_status: "publication_unresolved",
    schedule_draft_id: "draft-1",
  };
  const action = { kind: "interval", minutes: 180, version: 7 } as const;
  for (const draftStatus of ["publishing", undefined]) {
    const refused = harness({ settings, draftStatus });
    await refused.run(action);
    assert.deepEqual(refused.updates, []);
    assert.match(refused.answers[0] ?? "", /вышел ли последний пост/);
  }
  for (const draftStatus of ["approved", "published"]) {
    const allowed = harness({ settings, draftStatus });
    await allowed.run(action);
    assert.equal(allowed.updates.length, 1);
  }
});

test("a repeated tap whose change is already saved reports success without a write", async () => {
  const panel = harness({ stale: true });
  await panel.run({ kind: "interval", minutes: 720, version: 6 });
  assert.deepEqual(panel.updates, []);
  assert.match(panel.answers[0] ?? "", /Сохранено/);
});

test("the war ban is lifted only from its own confirmation page", async () => {
  const settings = harness();
  await settings.run({ kind: "view", page: "settings" });
  const data = (view: TelegramPanelView) =>
    buttons(view).flatMap((button) => ("callback_data" in button ? [button.callback_data] : []));
  assert.ok(!data(settings.shown[0].view).some((value) => value.startsWith("pnl:w:0")));
  assert.ok(data(settings.shown[0].view).includes("pnl:v:war"));
  const confirm = harness();
  await confirm.run({ kind: "view", page: "war" });
  assert.ok(data(confirm.shown[0].view).includes("pnl:w:0:7"));
});

test("a search redelivered after a worker took the job is still accepted once", async () => {
  const useCase = (row: object) =>
    new RunTelegramNewsUseCase(
      { async enqueueTelegramNewsJob() { return { id: "job", active_job_id: null, ...row }; } } as never,
      { async getOrCreateNewsSettings() { return SETTINGS; } } as never,
    ).execute({ ...request(), route: { kind: "news" } }, "claim");
  assert.equal(
    (await useCase({ enqueue_outcome: "queued", job_status: "processing" })).status,
    "research_queued",
  );
  await assert.rejects(useCase({ enqueue_outcome: "queued", job_status: "suppressed" }));
});

test("a draft that is gone falls back to the list of posts", async () => {
  const panel = harness({ pending: null });
  await panel.run({ kind: "view", page: "draft" });
  assert.equal(panel.shown[0].view.page, "posts");
});

test("errors show their state in words and link only open tasks", () => {
  const event = {
    kind: "error" as const, source: "ai", occurrences: 3, lastSeenAt: "2026-12-23T12:00:00.000Z",
  };
  const view: TelegramPanelView = {
    page: "errors", now: NOW, channelId: "@channel", settings: SETTINGS, total: 9,
    events: [
      { ...event, code: "timeout", issueNumber: 196, resolved: false },
      { ...event, code: "something_new", issueNumber: 150, resolved: true, occurrences: 5 },
    ],
  };
  const { text } = renderTelegramPanel(view);
  assert.match(text, /🟡 ИИ не ответил вовремя · 3 раза\n↳ последний раз вчера, 13:00\n↳ ещё не исправлено, задача #196/);
  assert.match(text, /Показаны 2 из 9/);
  assert.match(text, /🟢 Неожиданная ошибка · 5 раз\n/);
  assert.deepEqual(
    buttons(view).flatMap((button) => ("url" in button ? [button.url] : [])),
    ["https://github.com/ferbert-dev/telegram-news-agent/issues/196"],
  );
});

test("a paused bot offers to resume, and a long text stays within Telegram's limit", () => {
  const paused = { ...SETTINGS, schedule_interval_minutes: null, next_run_at: null };
  const home: TelegramPanelView = {
    page: "home", now: NOW, channelId: "-1001234", settings: paused, review: null, lastPost: null,
    unresolvedEvents: 0, usage: null, version: "local",
  };
  assert.match(renderTelegramPanel(home).text, /⚪ Бот · на паузе/);
  assert.ok(buttons(home).some(({ text }) => text === "7 · Снять с паузы…"));

  const long = renderTelegramPanel({
    page: "draft", now: NOW, channelId: "@channel", settings: SETTINGS,
    review: { ...REVIEW, body: "😀".repeat(3000) },
  });
  assert.ok(long.text.length <= 4096);
  assert.doesNotMatch(long.text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test("the gateway edits in place, tolerates no change, replaces a lost panel and reports real failures", async () => {
  const view: TelegramPanelView = {
    page: "language", now: NOW, channelId: "@channel", settings: SETTINGS,
  };
  const attempt = async (failure?: string) => {
    const methods: string[] = [];
    const gateway = new TelegramPanelGateway("token", async (_token, method) => {
      methods.push(method);
      if (failure && method === "editMessageText") throw new Error(failure);
      return {};
    });
    await gateway.show({ chatId: 1, messageId: 2, view });
    return methods;
  };
  assert.deepEqual(await attempt(), ["editMessageText"]);
  assert.deepEqual(await attempt("Bad Request: message is not modified"), ["editMessageText"]);
  assert.deepEqual(await attempt("Bad Request: message to edit not found"), [
    "editMessageText", "sendMessage",
  ]);
  await assert.rejects(attempt("Too Many Requests"), /Too Many Requests/);

  const expired = new TelegramPanelGateway("token", async () => { throw new Error("query is too old"); });
  await expired.answer({ callbackId: "cb" });
});

test("release notes come from the image, only for a real version, and may be absent", async () => {
  const notes = await new PanelReleaseGateway("v2.1.2+v2.1.2", NOW).read();
  assert.equal(notes.version, "v2.1.2");
  assert.match(notes.notes ?? "", /\S/);
  assert.equal((await new PanelReleaseGateway("v9.9.9", NOW).read()).notes, null);
  assert.equal((await new PanelReleaseGateway("rollback-abc1234", NOW).read()).notes, null);
});

test("the command menu lists /panel first, and a failure does not stop the start", async () => {
  const calls: Array<Record<string, unknown>> = [];
  await registerBotCommands("token", async (_token, _method, payload) => {
    calls.push(payload);
    return {};
  });
  assert.equal((calls[0].commands as Array<{ command: string }>)[0].command, "panel");
  const warnings: string[] = [];
  await registerBotCommands("token", async () => { throw new Error("secret detail"); }, {
    warn: (message: string) => { warnings.push(message); },
  });
  assert.deepEqual(warnings, ['{"event":"bot_commands_not_registered"}']);
});
