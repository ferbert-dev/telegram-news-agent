import OpenAI from "openai";

import { createOpenAiProvider, getOpenAiConfig } from "../../openai-provider.js";
import type { AiProviderPort, OpenAiSdkPort } from "../ai-provider.contracts.js";
import type { AiProviderDescriptor } from "./provider-descriptor.contracts.js";

type OpenAiConfig = NonNullable<ReturnType<typeof getOpenAiConfig>>;

/**
 * Work that picks from a list instead of writing. With the configured effort
 * (`high` in production) ranking 40 headlines never finished inside its
 * deadline; OpenAI recommends `low` for classification and routing.
 */
const LOW_EFFORT_OPERATIONS: ReadonlySet<unknown> = new Set([
  "feed_candidate_curation",
  "excluded_topic_classification",
]);

/**
 * Work whose requests are counted against a limit. The SDK repeats a failed
 * request twice on its own, which no limit above it would see.
 */
const NO_SDK_RETRY_OPERATIONS: ReadonlySet<unknown> = new Set(["excluded_topic_classification"]);

function withoutSdkRetries(client: OpenAiSdkPort): OpenAiSdkPort {
  const sdk = client as Partial<Pick<OpenAI, "withOptions">>;
  return typeof sdk.withOptions === "function" ? sdk.withOptions({ maxRetries: 0 }) : client;
}

/** The frozen provider has one effort and one client for everything, so others are composed beside it. */
function createOpenAiAdapter(config: OpenAiConfig, client: OpenAiSdkPort): AiProviderPort | null {
  const configured = createOpenAiProvider(config, { client }) as AiProviderPort | null;
  if (!configured?.generateStructured) return configured;
  const standard = configured.generateStructured;
  const lowConfig = config.reasoningEffort === "none" ? config : { ...config, reasoningEffort: "low" };
  const low = createOpenAiProvider(lowConfig, { client }) as AiProviderPort | null;
  const counted = createOpenAiProvider(
    lowConfig,
    { client: withoutSdkRetries(client) },
  ) as AiProviderPort | null;
  return {
    ...configured,
    generateStructured: (input) => {
      if (!LOW_EFFORT_OPERATIONS.has(input.usageOperation)) return standard(input);
      const chosen = NO_SDK_RETRY_OPERATIONS.has(input.usageOperation) ? counted : low;
      return (chosen?.generateStructured ?? standard)(input);
    },
  };
}

export const openaiProviderDescriptor: AiProviderDescriptor<OpenAiConfig, OpenAiSdkPort> = {
  id: "openai",
  displayName: "OpenAI",
  capabilities: ["generateStructured", "searchNews", "searchFeeds", "searchFact"],
  defaultOrderRank: 10,
  traits: {},
  configure: (env) => getOpenAiConfig(env),
  createClient: (config) => new OpenAI({ apiKey: config.apiKey }) as OpenAiSdkPort,
  createAdapter: createOpenAiAdapter,
};
