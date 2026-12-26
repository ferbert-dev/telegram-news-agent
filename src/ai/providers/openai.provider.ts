import OpenAI from "openai";

import type { AiProviderPort, OpenAiSdkPort } from "../ai-provider.contracts.js";
import { createOpenAiProvider, type OpenAiClient, type OpenAiConfig } from "./openai.adapter.js";
import type { AiProviderDescriptor } from "./provider-descriptor.contracts.js";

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
    model: env.OPENAI_MODEL?.trim() || "gpt-5.4-2026-03-05",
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
 * For calls that carry a `requestBudget`. The SDK repeats a failed request
 * twice on its own, which the budget would not see. Such calls are short
 * classifications too, so they run at `low` effort.
 */
function withoutSdkRetries(client: OpenAiSdkPort): OpenAiSdkPort {
  const sdk = client as Partial<Pick<OpenAI, "withOptions">>;
  return typeof sdk.withOptions === "function" ? sdk.withOptions({ maxRetries: 0 }) : client;
}

/** An adapter has one effort and one client for everything, so others are composed beside it. */
function createOpenAiAdapter(config: OpenAiConfig, client: OpenAiSdkPort): AiProviderPort {
  const build = (withConfig: OpenAiConfig, withClient: OpenAiSdkPort) =>
    createOpenAiProvider(withConfig, { client: withClient as OpenAiClient });
  const configured = build(config, client);
  const lowConfig = config.reasoningEffort === "none" ? config : { ...config, reasoningEffort: "low" };
  const low = build(lowConfig, client);
  const counted = build(lowConfig, withoutSdkRetries(client));
  return {
    ...configured,
    generateStructured: (input) => {
      const chosen = input.requestBudget
        ? counted
        : LOW_EFFORT_OPERATIONS.has(input.usageOperation) ? low : configured;
      return chosen.generateStructured!(input);
    },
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
