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
const LOW_EFFORT_OPERATIONS: ReadonlySet<unknown> = new Set(["feed_candidate_curation"]);

/** The frozen provider has one effort for everything, so a second one is composed beside it. */
function createOpenAiAdapter(config: OpenAiConfig, client: OpenAiSdkPort): AiProviderPort | null {
  const configured = createOpenAiProvider(config, { client }) as AiProviderPort | null;
  if (!configured?.generateStructured || config.reasoningEffort === "none") return configured;
  const low = createOpenAiProvider(
    { ...config, reasoningEffort: "low" },
    { client },
  ) as AiProviderPort | null;
  const standard = configured.generateStructured;
  return {
    ...configured,
    generateStructured: (input) =>
      (LOW_EFFORT_OPERATIONS.has(input.usageOperation) ? low?.generateStructured ?? standard : standard)(input),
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
