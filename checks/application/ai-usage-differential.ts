import assert from "node:assert/strict";
import test from "node:test";

import * as legacy from "../../src/ai-usage.js";
import * as typed from "../../src/telemetry/ai-usage.adapters.js";

/**
 * Runs the two usage helpers typed code took from the frozen `src/ai-usage.js`
 * beside their typed versions: same usage event, same ledger writes, same
 * result, same warning when a write fails.
 */
const CALL = { model: "contents", operation: "article_content" };

test("the typed Exa usage event is the legacy one", () => {
  const responses = [
    undefined, null, {}, { requestId: "r-1" }, { id: "i-1" }, { requestId: "r-1", id: "i-1" },
    { requestId: null, id: "i-1" }, { requestId: "", id: "i-1" }, { requestId: null, id: null },
    { requestId: "r-1", results: [{ url: "https://example.com" }], costDollars: { total: 1 } },
  ];
  for (const response of responses) {
    assert.deepEqual(
      typed.exaUsageEvent(response as never, CALL),
      legacy.exaUsageEvent(response, CALL),
      JSON.stringify(response),
    );
  }
});

const event = (over: Record<string, unknown> = {}) => ({
  ...typed.openAiUsageEvent(
    {
      id: "resp-1",
      output: [{ type: "web_search_call" }],
      usage: { input_tokens: 1_000, input_tokens_details: { cached_tokens: 200 }, output_tokens: 50 },
    },
    { model: "gpt-5.6-luna", operation: "classification" },
  ),
  ...over,
});

async function record(
  implementation: (...args: never[]) => Promise<unknown>,
  events: unknown,
  context: unknown,
  answer: (index: number) => unknown,
) {
  const writes: unknown[] = [];
  const warnings: unknown[][] = [];
  const repository = {
    async recordAiUsage(input: unknown) {
      writes.push(input);
      return answer(writes.length - 1);
    },
  };
  const { warn } = console;
  console.warn = (...args: unknown[]) => void warnings.push(args);
  try {
    const result = await implementation(
      ...([repository, events, ...(context === undefined ? [] : [context])] as never[]),
    );
    return { result, writes, warnings };
  } finally {
    console.warn = warn;
  }
}

test("the typed recorder writes, returns and warns exactly as the legacy one", async () => {
  const eventSets = [
    undefined, null, [], [null, undefined], [event()],
    [event(), null, typed.exaUsageEvent({ requestId: "r-1" }, CALL), event({ operation: "third" })],
    // Research hands over events it did not build itself, so gaps must survive.
    [{ provider: "gemini", model: "m", operation: "o" }],
  ];
  const contexts = [
    undefined, {}, { channelId: "7" }, { channelId: null, searchRunId: "8", articleId: "9" },
    { channelId: "7", searchRunId: "8", articleId: "9" },
  ];
  const answers: Array<(index: number) => unknown> = [
    (index) => ({ id: `row-${index}` }),
    () => null,
    // One failed write must not lose the ones after it.
    (index) => {
      if (index === 0) throw new Error("private detail");
      return { id: `row-${index}` };
    },
  ];
  let written = 0;
  let warned = 0;
  for (const events of eventSets) {
    for (const context of contexts) {
      for (const answer of answers) {
        const expected = await record(legacy.recordAiUsageEvents as never, events, context, answer);
        const actual = await record(typed.recordAiUsageEvents as never, events, context, answer);
        assert.deepEqual(actual, expected, JSON.stringify({ events, context }));
        assert.doesNotMatch(JSON.stringify(actual.warnings), /private detail/);
        written += actual.writes.length;
        warned += actual.warnings.length;
      }
    }
  }
  assert.ok(written > 0 && warned > 0, "writes and failures must both be covered");
});

test("without a usable repository both record nothing", async () => {
  for (const repository of [undefined, null, {}, { recordAiUsage: "no" }]) {
    assert.deepEqual(await typed.recordAiUsageEvents(repository as never, [event()] as never), []);
    assert.deepEqual(await legacy.recordAiUsageEvents(repository, [event()]), []);
  }
});
