import assert from "node:assert/strict";
import test from "node:test";

import {
  ERROR_JOURNAL_MESSAGE_LIMIT,
  ERROR_JOURNAL_STACK_LIMIT,
  ErrorJournalRecorder,
  errorJournalFingerprint,
  ownErrorStackFrames,
  prepareErrorJournalEvent,
} from "../../src/operations/error-journal.js";
import { TelegramErrorJournalNotificationAdapter } from "../../src/telegram/telegram-error-journal-notification.adapter.js";

const TELEGRAM_SECRET = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcd";
const OPENAI_SECRET = "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
const EXA_SECRET = "exa-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
const BEARER_SECRET = "Bearer abcdefghijklmnopqrstuvwxyz.123456";
const POSTGRES_SECRET = "postgresql://bot:super-secret-password@db.internal/news";

function errorWith(message: string, stack: string): Error & { code: string } {
  const error = Object.assign(new TypeError(message), { code: "provider_failed" });
  error.stack = stack;
  return error;
}

test("error journal redacts credentials and caps message and stack before persistence", () => {
  const error = errorWith(
    `${TELEGRAM_SECRET} ${OPENAI_SECRET} ${EXA_SECRET} ${BEARER_SECRET} ${POSTGRES_SECRET} ${"x".repeat(ERROR_JOURNAL_MESSAGE_LIMIT)}`,
    `TypeError: ${TELEGRAM_SECRET}\n    at run (/app/src/research/run.ts:12:34)\n${OPENAI_SECRET} ${EXA_SECRET} ${BEARER_SECRET} ${POSTGRES_SECRET} ${"y".repeat(ERROR_JOURNAL_STACK_LIMIT)}`,
  );

  const event = prepareErrorJournalEvent({ source: "Scheduled Run", error });
  const serialized = `${event.message}\n${event.stack}`;

  for (const secret of [
    TELEGRAM_SECRET,
    OPENAI_SECRET,
    EXA_SECRET,
    "abcdefghijklmnopqrstuvwxyz.123456",
    "super-secret-password",
  ]) {
    assert.doesNotMatch(serialized, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(serialized, /REDACTED_TELEGRAM_TOKEN/);
  assert.match(serialized, /REDACTED_API_KEY/);
  assert.match(serialized, /Bearer \[REDACTED_TOKEN\]/);
  assert.match(serialized, /postgresql:\/\/bot:\[REDACTED_PASSWORD\]@db\.internal/);
  assert.equal(event.message.length, ERROR_JOURNAL_MESSAGE_LIMIT);
  assert.equal(event.stack?.length, ERROR_JOURNAL_STACK_LIMIT);
  assert.equal(event.source, "scheduled_run");
});

test("fingerprints exclude messages and use normalized own-code frames", () => {
  const first = errorWith(
    "first message",
    "TypeError: first message\n    at execute (file:///app/dist/telegram/job.js:42:9)\n    at library (/app/node_modules/pkg/index.js:2:1)",
  );
  const second = errorWith(
    "completely different message",
    "TypeError: completely different message\n    at execute (file:///app/dist/telegram/job.js:42:9)",
  );

  assert.deepEqual(ownErrorStackFrames(first), ["src/telegram/job.ts:42"]);
  assert.equal(
    errorJournalFingerprint({ source: "telegram_news_job", error: first }),
    errorJournalFingerprint({ source: "telegram_news_job", error: second }),
  );
  assert.notEqual(
    errorJournalFingerprint({ source: "scheduled_run", error: first }),
    errorJournalFingerprint({ source: "telegram_news_job", error: first }),
  );
});

test("recorder notifies once for a new fingerprint and never throws", async () => {
  let records = 0;
  let notifications = 0;
  let marked = 0;
  const recorder = new ErrorJournalRecorder(
    {
      async recordManagementEvent() {
        records += 1;
        return {
          id: "00000000-0000-4000-8000-000000000001",
          isNew: records === 1,
          firstSeenAt: "2026-12-23T10:00:00.000Z",
        };
      },
      async markManagementEventNotified() {
        marked += 1;
        return true;
      },
    },
    {
      async notify(input) {
        notifications += 1;
        assert.deepEqual(input, {
          source: "scheduled_run",
          code: "provider_failed",
          time: "2026-12-23T10:00:00.000Z",
        });
        return true;
      },
    },
  );
  const error = errorWith("boom", "at run (/app/src/scheduler/run.ts:9:1)");

  await recorder.record({ source: "scheduled_run", error });
  await recorder.record({ source: "scheduled_run", error });
  assert.deepEqual({ records, notifications, marked }, { records: 2, notifications: 1, marked: 1 });

  const failing = new ErrorJournalRecorder(
    {
      async recordManagementEvent() { throw new Error("database unavailable"); },
      async markManagementEventNotified() { throw new Error("unused"); },
    },
    { async notify() { throw new Error("unused"); } },
    { warn() { throw new Error("hostile logger"); } },
  );
  await assert.doesNotReject(failing.record({ source: "runtime_start", error }));

  // An unreachable database must not hold up the shutdown that follows.
  const hanging = new ErrorJournalRecorder(
    {
      recordManagementEvent: () => new Promise(() => {}),
      async markManagementEventNotified() { return true; },
    },
    { async notify() { return true; } },
    {},
    20,
  );
  await hanging.record({ source: "runtime_unhandled", error });
});

test("Telegram notification requires a private review chat and exposes no error text", async () => {
  const calls: Array<[string, unknown]> = [];
  const adapter = new TelegramErrorJournalNotificationAdapter({
    token: "token",
    channelId: "@channel",
    settings: { async getNewsSettings() { return { review_chat_id: 123 } as never; } },
    async callTelegram(_token, method, body) {
      calls.push([method, body]);
      return method === "getChat" ? { type: "private" } : { message_id: 1 };
    },
  });

  assert.equal(
    await adapter.notify({
      source: "runtime_start",
      code: "runtime_start_failed",
      time: "2026-12-23T10:00:00.000Z",
    }),
    true,
  );
  assert.deepEqual(calls.map(([method]) => method), ["getChat", "sendMessage"]);
  const sent = JSON.stringify(calls[1]?.[1]);
  assert.match(sent, /Новая ошибка/);
  assert.match(sent, /runtime_start_failed/);
  assert.doesNotMatch(sent, /message|stack|secret/i);

  let sentToGroup = false;
  const group = new TelegramErrorJournalNotificationAdapter({
    token: "token",
    channelId: "@channel",
    settings: { async getNewsSettings() { return { review_chat_id: 123 } as never; } },
    async callTelegram(_token, method) {
      if (method === "sendMessage") sentToGroup = true;
      return { type: "supergroup" };
    },
  });
  assert.equal(
    await group.notify({ source: "scheduled_run", code: "failed", time: "now" }),
    false,
  );
  assert.equal(sentToGroup, false);
});
