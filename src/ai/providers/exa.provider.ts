import { Exa } from "exa-js";

import type { ExaSdkPort } from "../ai-provider.contracts.js";
import { createExaProvider, type ExaClient } from "./exa.adapter.js";
import { getExaConfig, type ExaConfig } from "./exa.config.js";
import type { AiProviderDescriptor } from "./provider-descriptor.contracts.js";

export const exaProviderDescriptor: AiProviderDescriptor<ExaConfig, ExaSdkPort> = {
  id: "exa",
  displayName: "Exa",
  capabilities: ["searchNews", "searchFeeds", "searchFact"],
  defaultOrderRank: 0,
  traits: {
    haltsCascadeOnQuotaExhaustion: true,
    exclusiveOperations: ["searchFact"],
    sequentialOperations: ["searchFact"],
    supportsConnectionTest: true,
    includeInDefaultOrderOnlyIfConfigured: true,
  },
  configure: getExaConfig,
  createClient: (config) => new Exa(config.apiKey) as ExaSdkPort,
  createAdapter: (config, client) => createExaProvider(config, { client: client as ExaClient }),
};
