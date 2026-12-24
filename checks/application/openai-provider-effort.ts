import assert from "node:assert/strict";
import test from "node:test";

import { z } from "zod";

import { openaiProviderDescriptor } from "../../src/ai/providers/openai.provider.js";

async function effortFor(usageOperation: string | undefined, reasoningEffort: string) {
  const efforts: unknown[] = [];
  const client = {
    responses: {
      async parse(request: { reasoning: { effort: string } }) {
        efforts.push(request.reasoning.effort);
        return { id: "r", output_parsed: { ok: true }, output: [] };
      },
    },
  };
  const adapter = openaiProviderDescriptor.createAdapter(
    { apiKey: "test", model: "gpt-5.4", reasoningEffort },
    client,
  );
  assert.equal(adapter?.name, "openai");
  assert.equal(adapter?.model, "gpt-5.4");
  await adapter!.generateStructured!({
    systemInstruction: "s", input: {}, schemaName: "x",
    zodSchema: z.object({ ok: z.boolean() }),
    ...(usageOperation ? { usageOperation } : {}),
  });
  return efforts;
}

test("ranking candidates runs at low effort, writing keeps the configured one", async () => {
  assert.deepEqual(await effortFor("feed_candidate_curation", "high"), ["low"]);
  assert.deepEqual(await effortFor("excluded_topic_classification", "high"), ["high"]);
  assert.deepEqual(await effortFor("editorial_draft", "high"), ["high"]);
  assert.deepEqual(await effortFor(undefined, "high"), ["high"]);
});

test("a configured effort of none is never raised", async () => {
  assert.deepEqual(await effortFor("feed_candidate_curation", "none"), ["none"]);
});

test("only counted work turns off the SDK's own retries", async () => {
  const used: string[] = [];
  const clientNamed = (name: string) => ({
    responses: { async parse() { used.push(name); return { id: "r", output_parsed: { ok: true }, output: [] }; } },
  });
  const client = {
    ...clientNamed("standard"),
    withOptions(options: unknown) {
      assert.deepEqual(options, { maxRetries: 0 });
      return clientNamed("no-retry");
    },
  };
  for (const reasoningEffort of ["high", "none"]) {
    used.length = 0;
    const adapter = openaiProviderDescriptor.createAdapter({ apiKey: "test", model: "gpt-5.4", reasoningEffort }, client);
    for (const requestBudget of [{ tryConsume: () => true }, undefined]) {
      await adapter!.generateStructured!({
        systemInstruction: "s", input: {}, schemaName: "x", zodSchema: z.object({ ok: z.boolean() }),
        usageOperation: "excluded_topic_classification", requestBudget,
      });
    }
    assert.deepEqual(used, ["no-retry", "standard"]);
  }
});
