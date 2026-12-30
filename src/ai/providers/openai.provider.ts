import OpenAI from "openai";

import type { AiProviderPort, OpenAiSdkPort } from "../ai-provider.contracts.js";
import { createOpenAiProvider, type OpenAiClient, type OpenAiConfig } from "./openai.adapter.js";
import type { AiProviderDescriptor } from "./provider-descriptor.contracts.js";

/**
 * Picked for the free daily tokens OpenAI gives organisations that share data
 * (`docs/operations.md`); the newest models are not in that offer. Chosen here and not
 * in `OPENAI_MODEL`, which only the frozen legacy runtime still reads: a
 * failed release then rolls the models back together with the code.
 */
export const OPENAI_MAIN_MODEL = "gpt-6.1-sol";
/** Stronger and five times the price, so only for the rare last edit of an article. */
export const OPENAI_REFINE_MODEL = "gpt-6-astra";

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
    model: OPENAI_MAIN_MODEL,
    reasoningEffort,
  };
}

/**
 * Work that prepares the article instead of writing it. With the configured effort
 * (`high` in production) ranking 40 headlines never finished inside its
 * deadline; OpenAI recommends `low` for classification and routing. Naming up
 * to five facts to look up did not finish on gpt-6.1-sol in 60 seconds, nor in
 * 120 the next time.
 */
const LOW_EFFORT_OPERATIONS: ReadonlySet<unknown> = new Set([
  "feed_candidate_curation",
  "fact_plan",
]);

const REFINE_OPERATION = "editorial_enrichment_refine";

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
  const lowConfig = { ...config, reasoningEffort: "low" };
  // Models since GPT-6 refuse `none`.
  const configured = build(config.reasoningEffort === "none" ? lowConfig : config, client);
  const low = build(lowConfig, client);
  const counted = build(lowConfig, withoutSdkRetries(client));
  // Trimming a finished text is a small job, and this model is a costly one.
  const refine = build({ ...config, model: OPENAI_REFINE_MODEL, reasoningEffort: "medium" }, client);
  const chosenFor = (input: Record<string, unknown>) => {
    if (input.requestBudget) return counted;
    if (input.usageOperation === REFINE_OPERATION) return refine;
    return LOW_EFFORT_OPERATIONS.has(input.usageOperation) ? low : configured;
  };
  return {
    ...configured,
    modelFor: (input) => chosenFor(input).model ?? null,
    generateStructured: (input) => chosenFor(input).generateStructured!(input),
  };
}

export const openaiProviderDescriptor: AiProviderDescriptor<OpenAiConfig, OpenAiSdkPort> = {
  id: "openai",
  displayName: "OpenAI",
  capabilities: ["generateStructured", "searchNews", "searchFeeds", "searchFact"],
  defaultOrderRank: 10,
  traits: {},
  configure: getTypedOpenAiProviderConfig,
  createClient: (config) => new OpenAI({ apiKey: config.apiKey }) as OpenAiSdkPort,
  createAdapter: createOpenAiAdapter,
};
