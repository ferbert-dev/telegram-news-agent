import assert from "node:assert/strict";
import test from "node:test";

import { createFallbackAiProvider } from "../../src/ai/ai-provider-composition.js";
import { AiProviderFailureJournalAdapter } from "../../src/operations/ai-provider-failure-journal.adapter.js";
import {
  prepareErrorJournalEvent,
  publicErrorCode,
} from "../../src/operations/error-journal.js";
import type { RecordErrorJournalEventInput } from "../../src/operations/operations-application.contracts.js";

function journal() {
  const recorded: RecordErrorJournalEventInput[] = [];
  return {
    recorded,
    notifier: new AiProviderFailureJournalAdapter({
      async record(input) { recorded.push(input); },
    }),
  };
}

const overloaded = async () => {
  throw Object.assign(new Error("overloaded"), { status: 503 });
};

test("a request rescued by the next provider records no incident", async () => {
  const { recorded, notifier } = journal();
  const provider = createFallbackAiProvider([
    { name: "openai", generateStructured: overloaded },
    { name: "gemini", async generateStructured() { return { provider: "gemini" }; } },
  ], { log: { warn() {} }, sleep: async () => {}, failureNotifier: notifier });

  const result = await provider.generateStructured({ usageOperation: "feed_candidate_curation" });

  assert.equal(result.provider, "gemini");
  assert.deepEqual(recorded, []);
});

test("a request no provider answered is one incident, however many attempts it took", async () => {
  const { recorded, notifier } = journal();
  const provider = createFallbackAiProvider([
    { name: "openai", generateStructured: overloaded },
    { name: "gemini", generateStructured: overloaded },
  ], { log: { warn() {} }, sleep: async () => {}, failureNotifier: notifier });

  await assert.rejects(provider.generateStructured({ usageOperation: "feed_candidate_curation" }));

  assert.equal(recorded.length, 1);
  const event = prepareErrorJournalEvent(recorded[0]!);
  assert.equal(event.source, "ai:feed_candidate_curation");
  assert.equal(event.code, "upstream_unavailable");
  assert.match(event.message, /^gemini /);
  assert.equal(event.stack, null);
});

test("a planned retry that never runs still ends in one incident", async () => {
  const { recorded, notifier } = journal();
  let clock = 0;
  const provider = createFallbackAiProvider([
    { name: "openai", generateStructured: overloaded },
  ], {
    log: { warn() {} },
    now: () => new Date(clock),
    // The delay before the retry uses up everything that is left.
    sleep: async () => { clock += 60_000; },
    providerDeadlineMs: 1_000,
    failureNotifier: notifier,
  });

  await assert.rejects(provider.generateStructured({ usageOperation: "fact_plan" }));

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.code, "upstream_unavailable");
});

test("a next provider that turns out to be throttled does not hide the failure", async () => {
  const { recorded, notifier } = journal();
  const provider = createFallbackAiProvider([
    { name: "openai", generateStructured: overloaded },
    { name: "gemini", async generateStructured() {
      throw Object.assign(new Error("rate"), { status: 429 });
    } },
  ], { log: { warn() {} }, sleep: async () => {}, failureNotifier: notifier });

  for (let call = 0; call < 7; call += 1) {
    await assert.rejects(provider.generateStructured({ usageOperation: "fact_plan" }));
  }

  assert.equal(recorded.length, 7);
});

test("a rejected schema is its own cause, not a generic provider failure", async () => {
  for (const rejection of [
    { status: 400, code: "invalid_json_schema" },
    { status: 400, param: "text.format.schema" },
    { status: 400, error: { param: "text.format.schema" } },
  ]) {
    const { recorded, notifier } = journal();
    const provider = createFallbackAiProvider([
      { name: "openai", async generateStructured() {
        throw Object.assign(new Error("Invalid schema"), rejection);
      } },
    ], { log: { warn() {} }, failureNotifier: notifier });
    await assert.rejects(provider.generateStructured({ usageOperation: "fact_plan" }));
    assert.equal(prepareErrorJournalEvent(recorded[0]!).code, "invalid_schema");
  }
});

test("repeats share a fingerprint, another cause or operation does not", async () => {
  const { recorded, notifier } = journal();
  const alert = {
    attemptId: "a", correlationId: "trace-1", operation: "feed_candidate_curation",
    provider: "gemini", model: "m", attemptNumber: 4, latencyMs: 52_875,
    errorCode: "timeout", continuation: "request_failed" as const,
  };
  await notifier.notify(alert);
  await notifier.notify({ ...alert, attemptId: "b", correlationId: "trace-2", latencyMs: 60_001 });
  await notifier.notify({ ...alert, errorCode: "quota_exhausted" });
  await notifier.notify({ ...alert, operation: "editorial_draft" });

  const prints = recorded.map((input) => prepareErrorJournalEvent(input).fingerprint);
  assert.equal(prints[0], prints[1]);
  assert.equal(new Set(prints).size, 3);
});

test("every code the provider layer can report may be published as it is", () => {
  for (const code of [
    "authentication_failed", "quota_exhausted", "invalid_schema", "timeout",
    "rate_limited", "network_error", "upstream_unavailable",
    "structured_output_missing", "schema_validation_failed", "model_refusal",
    "invalid_response", "provider_failed",
  ]) assert.equal(publicErrorCode(code), code);
});
