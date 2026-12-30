import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { Agent } from "undici";
import { z } from "zod";

import { DEFAULT_PROVIDER_OPERATION_DEADLINES_MS } from "../../src/ai/ai-provider-composition.js";
import { createOpenAiClient, OPENAI_MAIN_MODEL, OPENAI_SILENCE_LIMIT_MS, OPENAI_REFINE_MODEL, openaiProviderDescriptor } from "../../src/ai/providers/openai.provider.js";
import { getOpenAiStandardPricing } from "../../src/telemetry/ai-usage.adapters.js";

async function effortFor(usageOperation: string | undefined, reasoningEffort: string, model = "gpt-5.4") {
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
    { apiKey: "test", model, reasoningEffort },
    client,
  );
  assert.equal(adapter?.name, "openai");
  assert.equal(adapter?.model, model);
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

test("the last edit of an article goes to the second model at the configured effort", async () => {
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
    ["gpt-5.4-2026-03-05", "xhigh"], ["gpt-5.2-2025-12-11", "high"],
  ]);
});

test("both models have their price, and production is asked whether it reaches them", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/deploy.yml", import.meta.url), "utf8");
  assert.ok(workflow.includes(`[process.env.OPENAI_MODEL?.trim() || "${OPENAI_MAIN_MODEL}", "${OPENAI_REFINE_MODEL}"]`));
  const prices = [OPENAI_MAIN_MODEL, OPENAI_REFINE_MODEL].map((model) => {
    const price = getOpenAiStandardPricing(model);
    return [price?.inputUsdPerMillion, price?.cachedInputUsdPerMillion, price?.outputUsdPerMillion];
  });
  assert.deepEqual(prices, [[2.5, 0.25, 15], [1.75, 0.175, 14]]);
});

test("the article is written one step above high, and no other setting is raised", async () => {
  assert.deepEqual(await effortFor("editorial_enrichment", "high"), ["xhigh"]);
  assert.deepEqual(await effortFor("editorial_enrichment", "medium"), ["medium"]);
  assert.deepEqual(await effortFor("editorial_enrichment", "high", "gpt-5"), ["high"]);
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

test("the silence limit of the connection is ours, not the 300 seconds of Node's fetch", async () => {
  const server = createServer((_request, response) => {
    setTimeout(() => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ id: "r", output: [] }));
    }, 2_500);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const ask = (limitMs: number) =>
    createOpenAiClient("test", limitMs, `http://127.0.0.1:${port}`)
      .withOptions({ maxRetries: 0 })
      .responses.create({ model: "gpt-5.4", input: "x" });
  try {
    const [cut, answered] = await Promise.allSettled([ask(500), ask(10_000)]);
    assert.equal(cut.status, "rejected");
    assert.equal(answered.status, "fulfilled");
    for (const operations of Object.values(DEFAULT_PROVIDER_OPERATION_DEADLINES_MS)) {
      for (const ms of Object.values(operations)) assert.ok(ms < OPENAI_SILENCE_LIMIT_MS);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the client the bot gets carries the longer silence limit", () => {
  const client = openaiProviderDescriptor.createClient!(
    { apiKey: "test", model: "gpt-5.4", reasoningEffort: "high" },
  ) as unknown as { fetchOptions?: { dispatcher?: object } };
  const dispatcher = client.fetchOptions?.dispatcher;
  assert.ok(dispatcher instanceof Agent);
  // undici keeps the options it was given under a symbol.
  const options = Object.getOwnPropertySymbols(dispatcher)
    .map((key) => (dispatcher as unknown as Record<symbol, unknown>)[key])
    .find((value) => (value as { headersTimeout?: number } | null)?.headersTimeout !== undefined) as
      { headersTimeout: number; bodyTimeout: number };
  assert.equal(options.headersTimeout, OPENAI_SILENCE_LIMIT_MS);
  assert.equal(options.bodyTimeout, OPENAI_SILENCE_LIMIT_MS);
});
