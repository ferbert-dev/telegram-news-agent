import assert from "node:assert/strict";
import test from "node:test";

import { createTelegramCallAdapter } from "../../src/telegram/transport/telegram-call.adapter.js";
import { TelegramSchedulerNotificationAdapter } from "../../src/scheduler/telegram-scheduler-notification.adapter.js";
import { SchedulerRunRecordAdapter } from "../../src/scheduler/scheduler-run-record.adapter.js";
import { LegacyTelegramControlAuditAdapter } from "../../src/telegram/legacy-telegram-control-audit.adapter.js";

import type {
  SchedulerAuditApplicationPort,
  SchedulerNotificationApplicationPort,
  SchedulerRunResult,
} from "../../src/scheduler/scheduler-application.contracts.js";
import type { TelegramControlAuditGateway } from "../../src/telegram/telegram-application.contracts.js";

// ---------------------------------------------------------------------------
// Typed Telegram call adapter
// ---------------------------------------------------------------------------

test("typed Telegram call adapter forwards token, method, body and signal unchanged", async () => {
  const calls: unknown[][] = [];
  const adapter = createTelegramCallAdapter(async (...args) => {
    calls.push(args);
    return { message_id: 7 };
  });
  const controller = new AbortController();

  const result = await adapter("token-1", "sendMessage", { chat_id: 5, text: "hi" }, { signal: controller.signal });

  assert.deepEqual(result, { message_id: 7 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), ["token-1", "sendMessage", { chat_id: 5, text: "hi" }]);
  assert.equal((calls[0][3] as { signal: AbortSignal }).signal, controller.signal);
});

test("typed Telegram call adapter preserves a 409 conflict as a typed error rather than wrapping it", async () => {
  // The polling worker treats HTTP 409 as fatal rather than transient, which
  // only works if status/errorCode survive the adapter untouched.
  const conflict = Object.assign(new Error("Telegram getUpdates failed: Conflict"), {
    name: "TelegramError",
    status: 409,
    errorCode: 409,
  });
  const adapter = createTelegramCallAdapter(async () => {
    throw conflict;
  });

  await assert.rejects(adapter("token-1", "getUpdates", {}), (error) => {
    assert.equal(error, conflict);
    assert.equal((error as { status: number }).status, 409);
    assert.equal((error as { name: string }).name, "TelegramError");
    return true;
  });
});

// ---------------------------------------------------------------------------
// Scheduler notification adapter
// ---------------------------------------------------------------------------

test("scheduler notification adapter sends sendMessage with the chat id and text", async () => {
  const calls: unknown[][] = [];
  const adapter = new TelegramSchedulerNotificationAdapter("token-2", async (...args) => {
    calls.push(args);
    return {};
  });

  await adapter.notify({ chatId: 42, text: "Scheduled article published." });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), [
    "token-2",
    "sendMessage",
    { chat_id: 42, text: "Scheduled article published." },
  ]);
  // No signal supplied means no options object at all, matching the legacy call shape.
  assert.equal(calls[0][3], undefined);
});

test("scheduler notification adapter forwards an abort signal and surfaces delivery failures to its caller", async () => {
  const controller = new AbortController();
  let seenSignal: AbortSignal | undefined;
  const forwarding = new TelegramSchedulerNotificationAdapter("token-2", async (_t, _m, _b, options) => {
    seenSignal = options?.signal;
    return {};
  });
  await forwarding.notify({ chatId: 1, text: "x", signal: controller.signal });
  assert.equal(seenSignal, controller.signal);

  // The adapter must not swallow errors itself; RunScheduledNewsOnceUseCase is
  // the one that decides these are best-effort, via its own .catch().
  const failure = new Error("telegram unavailable");
  const failing = new TelegramSchedulerNotificationAdapter("token-2", async () => {
    throw failure;
  });
  await assert.rejects(failing.notify({ chatId: 1, text: "x" }), (error) => error === failure);
});

// ---------------------------------------------------------------------------
// Scheduler run records
// ---------------------------------------------------------------------------

const okResult = { status: "published" } as SchedulerRunResult;
const runContext = { channelId: "@channel", scheduleRunId: "run-1", settingsVersion: 3 };

function runRecords(failing: { start?: Error; finish?: Error } = {}) {
  const calls: unknown[] = [];
  const warned: string[] = [];
  const adapter = new SchedulerRunRecordAdapter(
    {
      async startAgentRun(input) {
        calls.push(["start", input]);
        if (failing.start) throw failing.start;
        return "record-1";
      },
      async finishAgentRun(input) {
        calls.push(["finish", input]);
        if (failing.finish) throw failing.finish;
        return true;
      },
    },
    { warn: (message) => warned.push(message) },
  );
  return { calls, warned, adapter };
}

test("a scheduled run is recorded with its outcome and returns its own result", async () => {
  const { calls, warned, adapter } = runRecords();
  assert.equal(await adapter.run(runContext, async () => okResult), okResult);
  assert.deepEqual(calls, [
    ["start", { kind: "scheduled_news", reference: "run-1" }],
    ["finish", { id: "record-1", status: "succeeded", outcome: "published" }],
  ]);
  assert.deepEqual(warned, []);
});

test("a run whose record cannot be started still runs and publishes", async () => {
  // The predecessor wrote to Notion first and refused to run when that failed.
  const { calls, warned, adapter } = runRecords({ start: new Error("secret detail") });
  assert.equal(await adapter.run(runContext, async () => okResult), okResult);
  assert.equal(calls.length, 1);
  assert.equal(warned.length, 1);
  assert.doesNotMatch(warned[0]!, /secret detail/);
});

test("a record that cannot be finished changes neither a result nor an error", async () => {
  const { adapter } = runRecords({ finish: new Error("database unavailable") });
  assert.equal(await adapter.run(runContext, async () => okResult), okResult);
  const failure = new Error("research failed");
  await assert.rejects(
    adapter.run(runContext, async () => { throw failure; }),
    (error) => error === failure,
  );
});

test("a failed run records its class and code, never its message", async () => {
  const { calls, adapter } = runRecords();
  const failure = Object.assign(new TypeError("key sk-secret rejected"), { code: "upstream_unavailable" });
  await assert.rejects(
    adapter.run(runContext, async () => { throw failure; }),
    (error) => error === failure,
  );
  assert.deepEqual(calls[1], [
    "finish",
    { id: "record-1", status: "failed", errorCode: "TypeError:upstream_unavailable" },
  ]);
});

test("an aborted run is neither recorded nor started", async () => {
  const { calls, adapter } = runRecords();
  const reason = new Error("shutting down");
  let ran = false;
  await assert.rejects(
    adapter.run(runContext, async () => { ran = true; return okResult; }, AbortSignal.abort(reason)),
    (error) => error === reason,
  );
  assert.equal(ran, false);
  assert.deepEqual(calls, []);
});

// ---------------------------------------------------------------------------
// Telegram control audit adapter
// ---------------------------------------------------------------------------

const controlContext = { updateId: 11, updateKind: "callback_query", routeKind: "review_decision" as never };

test("telegram control audit adapter returns the operation result and logs start plus completion", async () => {
  const logged: string[] = [];
  const adapter = new LegacyTelegramControlAuditAdapter({ info: (message) => logged.push(message) });

  const outcome = await adapter.run(controlContext, async () => ({ status: "completed" }));

  assert.deepEqual(outcome, { status: "completed" });
  assert.equal(logged.length, 2);
  const events = logged.map((entry) => JSON.parse(entry) as { event: string; status?: unknown });
  assert.equal(events[0].event, "telegram_control_update_started");
  assert.equal(events[1].event, "telegram_control_update_completed");
  assert.equal(events[1].status, "completed");
});

test("telegram control audit adapter rethrows unchanged and never logs the error message", async () => {
  // Control payloads carry private message content; only a coarse error
  // identity may be audited.
  class ControlError extends Error {
    constructor(message: string) { super(message); this.name = "ControlError"; }
  }
  const failure = new ControlError("chat 12345 private draft text leaked");
  const logged: string[] = [];
  const adapter = new LegacyTelegramControlAuditAdapter({ info: (message) => logged.push(message) });

  await assert.rejects(
    adapter.run(controlContext, async () => { throw failure; }),
    (error) => error === failure,
  );
  const failureEvent = JSON.parse(logged[1]) as Record<string, unknown>;
  assert.equal(failureEvent.event, "telegram_control_update_failed");
  // A subclass makes this load-bearing: error.constructor.name or a wrong
  // field would not produce "ControlError".
  assert.equal(failureEvent.error_name, "ControlError");
  assert.doesNotMatch(logged.join("\n"), /private draft text leaked|12345/);
  // Pin the exact emitted key set, so a future change that spreads richer
  // context (chat id, message text) into the event fails here rather than
  // silently leaking.
  assert.deepEqual(
    Object.keys(failureEvent).sort(),
    ["duration_ms", "error_name", "event", "route_kind", "update_id", "update_kind"],
  );
});

test("telegram control audit adapter cannot let a throwing logger alter the routed outcome", async () => {
  const adapter = new LegacyTelegramControlAuditAdapter({
    info: () => { throw new Error("logger exploded"); },
  });

  assert.deepEqual(await adapter.run(controlContext, async () => ({ status: "completed" })), {
    status: "completed",
  });

  const failure = new Error("route failed");
  await assert.rejects(
    adapter.run(controlContext, async () => { throw failure; }),
    (error) => error === failure,
  );
});

// ---------------------------------------------------------------------------
// Structural proof: these adapters actually satisfy the ports the composition
// root will need. `implements` on the class covers two of them; this covers
// the assignability that matters at the register()/options call sites.
// ---------------------------------------------------------------------------

test("adapters are assignable to the exact ports the composition root requires", () => {
  const call = createTelegramCallAdapter(async () => ({}));

  const notification: SchedulerNotificationApplicationPort =
    new TelegramSchedulerNotificationAdapter("t", call);
  const audit: SchedulerAuditApplicationPort = runRecords().adapter;
  const controlAudit: TelegramControlAuditGateway = new LegacyTelegramControlAuditAdapter({ info() {} });

  assert.equal(typeof notification.notify, "function");
  assert.equal(typeof audit.run, "function");
  assert.equal(typeof controlAudit.run, "function");
  assert.equal(typeof call, "function");
});
