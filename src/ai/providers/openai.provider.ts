import OpenAI from "openai";
import { Agent } from "undici";

import type { AiProviderPort, OpenAiSdkPort } from "../ai-provider.contracts.js";
import { createOpenAiProvider, type OpenAiClient, type OpenAiConfig } from "./openai.adapter.js";
import type { AiProviderDescriptor } from "./provider-descriptor.contracts.js";

/**
 * Both are in the group of models that get 250 thousand free tokens a day in
 * the owner's account (2026-12-30); no GPT-6 model is.
 */
export const OPENAI_MAIN_MODEL = "gpt-5.4-2026-03-05";
/** For the last edit of an article that missed its length twice. */
export const OPENAI_REFINE_MODEL = "gpt-5.2-2025-12-11";

const OPENAI_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export function getTypedOpenAiProviderConfig(
  env: NodeJS.ProcessEnv = process.env,
): OpenAiConfig | null {
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) return null;
  const reasoningEffort = env.OPENAI_REASONING_EFFORT?.trim().toLowerCase() || "medium";
  if (!OPENAI_REASONING_EFFORTS.has(reasoningEffort)) {
    throw new Error(
      "OPENAI_REASONING_EFFORT must be one of none, low, medium, high, xhigh",
    );
  }
  return {
    apiKey,
    model: env.OPENAI_MODEL?.trim() || OPENAI_MAIN_MODEL,
    reasoningEffort,
  };
}

/**
 * Work that picks from a list instead of writing. With the configured effort
 * (`high` in production) ranking 40 headlines never finished inside its
 * deadline; OpenAI recommends `low` for classification and routing.
 */
const LOW_EFFORT_OPERATIONS: ReadonlySet<unknown> = new Set(["feed_candidate_curation"]);

/**
 * Writing the article, which gets one step more than a configured `high`: the
 * owner wants the best text, and the free daily tokens are far from used up.
 */
const WRITING_OPERATIONS: ReadonlySet<unknown> = new Set([
  "editorial_enrichment",
  "editorial_enrichment_retry",
]);

/**
 * For calls that carry a `requestBudget`. The SDK repeats a failed request
 * twice on its own, which the budget would not see. Such calls are short
 * classifications too, so they run at `low` effort.
 */
function withoutSdkRetries(client: OpenAiSdkPort): OpenAiSdkPort {
  const sdk = client as Partial<Pick<OpenAI, "withOptions">>;
  return typeof sdk.withOptions === "function" ? sdk.withOptions({ maxRetries: 0 }) : client;
}

/** An adapter has one model, effort and client for everything, so others are composed beside it. */
function createOpenAiAdapter(config: OpenAiConfig, client: OpenAiSdkPort): AiProviderPort {
  const build = (withConfig: OpenAiConfig, withClient: OpenAiSdkPort) =>
    createOpenAiProvider(withConfig, { client: withClient as OpenAiClient });
  const configured = build(config, client);
  const lowConfig = config.reasoningEffort === "none" ? config : { ...config, reasoningEffort: "low" };
  const low = build(lowConfig, client);
  const counted = build(lowConfig, withoutSdkRetries(client));
  // Not every model accepts `xhigh`, and a refusal would hand the article to Gemini.
  const writing = config.reasoningEffort === "high" && config.model.startsWith("gpt-5.4")
    ? build({ ...config, reasoningEffort: "xhigh" }, client)
    : configured;
  const refine = build({ ...config, model: OPENAI_REFINE_MODEL }, client);
  const chosenFor = (input: Record<string, unknown>) => {
    if (input.requestBudget) return counted;
    if (input.usageOperation === "editorial_enrichment_refine") return refine;
    if (WRITING_OPERATIONS.has(input.usageOperation)) return writing;
    return LOW_EFFORT_OPERATIONS.has(input.usageOperation) ? low : configured;
  };
  return {
    ...configured,
    modelFor: (input) => chosenFor(input).model ?? null,
    generateStructured: (input) => chosenFor(input).generateStructured!(input),
  };
}

/**
 * Node's own fetch gives up when an answer has not begun after 300 seconds, and
 * an article written at `xhigh` took 277 on the integration stage. The deadline
 * of each operation decides instead; this only has to be longer than all of
 * them, like the SDK's own 10 minutes.
 */
export const OPENAI_SILENCE_LIMIT_MS = 600_000;

export function createOpenAiClient(apiKey: string, silenceLimitMs = OPENAI_SILENCE_LIMIT_MS, baseURL?: string): OpenAI {
  const dispatcher = new Agent({ headersTimeout: silenceLimitMs, bodyTimeout: silenceLimitMs });
  return new OpenAI({ apiKey, ...(baseURL ? { baseURL } : {}), fetchOptions: { dispatcher } });
}

export const openaiProviderDescriptor: AiProviderDescriptor<OpenAiConfig, OpenAiSdkPort> = {
  id: "openai",
  displayName: "OpenAI",
  capabilities: ["generateStructured", "searchNews", "searchFeeds", "searchFact"],
  defaultOrderRank: 10,
  traits: {},
  configure: getTypedOpenAiProviderConfig,
  createClient: (config) => createOpenAiClient(config.apiKey) as OpenAiSdkPort,
  createAdapter: createOpenAiAdapter,
};
