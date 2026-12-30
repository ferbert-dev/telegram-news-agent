import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { z } from "zod";

import { OPENAI_MAIN_MODEL, OPENAI_REFINE_MODEL, openaiProviderDescriptor } from "../../src/ai/providers/openai.provider.js";
import { getOpenAiStandardPricing } from "../../src/telemetry/ai-usage.adapters.js";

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

test("ranking and planning run at low effort, writing keeps the configured one", async () => {
  assert.deepEqual(await effortFor("feed_candidate_curation", "high"), ["low"]);
  assert.deepEqual(await effortFor("fact_plan", "high"), ["low"]);
  assert.deepEqual(await effortFor("excluded_topic_classification", "high"), ["high"]);
  assert.deepEqual(await effortFor("editorial_draft", "high"), ["high"]);
  assert.deepEqual(await effortFor(undefined, "high"), ["high"]);
});

test("the last edit of an article goes to the stronger model at medium effort", async () => {
  const requests: Array<{ model: string; reasoning: { effort: string } }> = [];
  const client = {
    responses: {
      async parse(request: (typeof requests)[number]) {
        requests.push(request);
        return { id: "r", output_parsed: { ok: true }, output: [], usage: { input_tokens: 1, output_tokens: 1 } };
      },
    },
  };
  const adapter = openaiProviderDescriptor.createAdapter(
    { apiKey: "test", model: OPENAI_MAIN_MODEL, reasoningEffort: "high" }, client,
  )!;
  for (const usageOperation of ["editorial_enrichment_retry", "editorial_enrichment_refine"]) {
    const input = { systemInstruction: "s", input: {}, schemaName: "x", zodSchema: z.object({ ok: z.boolean() }), usageOperation };
    const result = await adapter.generateStructured!(input);
    assert.equal(result.model, adapter.modelFor!(input));
  }
  assert.deepEqual(requests.map(({ model, reasoning }) => [model, reasoning.effort]), [
    ["gpt-6.1-sol", "high"], ["gpt-6-astra", "medium"],
  ]);
});

test("both models have their price, and production is asked whether it reaches them", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/deploy.yml", import.meta.url), "utf8");
  assert.ok(workflow.includes(`["${OPENAI_MAIN_MODEL}", "${OPENAI_REFINE_MODEL}"]`));
  const prices = [OPENAI_MAIN_MODEL, OPENAI_REFINE_MODEL].map((model) => {
    const price = getOpenAiStandardPricing(model);
    return [price?.inputUsdPerMillion, price?.cachedInputUsdPerMillion, price?.outputUsdPerMillion];
  });
  assert.deepEqual(prices, [[2, 0.1, 10], [10, 1, 50]]);
});

test("an effort of none, which models since GPT-6 refuse, becomes low", async () => {
  assert.deepEqual(await effortFor("feed_candidate_curation", "none"), ["low"]);
  assert.deepEqual(await effortFor("editorial_draft", "none"), ["low"]);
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
