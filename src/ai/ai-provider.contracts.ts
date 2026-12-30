export type AiProviderOperation =
  | "generateStructured"
  | "searchNews"
  | "searchFeeds"
  | "searchFact";

export type AiProviderResult = {
  provider?: string;
  model?: string;
  usageEvents?: unknown[];
  providerDiagnostics?: Record<string, unknown> | null;
  [key: string]: unknown;
};

export type AiProviderPort = {
  name: string;
  model?: string | null;
  /** The model this input goes to, for a provider that uses more than one. */
  modelFor?: (input: Record<string, unknown>) => string | null;
  generateStructured?: (input: Record<string, unknown>) => Promise<AiProviderResult>;
  searchNews?: (input: Record<string, unknown>) => Promise<AiProviderResult>;
  searchFeeds?: (input: Record<string, unknown>) => Promise<AiProviderResult>;
  searchFact?: (input: Record<string, unknown>) => Promise<AiProviderResult>;
  testConnection?: () => Promise<AiProviderResult>;
};

import type { AiProviderAttemptsPersistence } from "../ai-provider-attempts-persistence.contracts.js";

export type AiProviderAttemptWriter = Pick<
  AiProviderAttemptsPersistence,
  "startAiProviderAttempt" | "completeAiProviderAttempt"
>;

/**
 * An optional `requestBudget` on a `generateStructured` input: a limit the
 * caller shares between many calls. Each provider is then asked once instead
 * of being retried, and every request is taken from the budget first.
 */
export type AiRequestBudget = { tryConsume(): boolean };

export type AiProviderLogger = { warn?: (message: string) => void };

export type AiProviderFailureContinuation =
  | "retrying_same_provider"
  | "trying_next_provider"
  | "request_failed";

export type AiProviderFailureAlert = {
  attemptId: string;
  correlationId: string;
  operation: string;
  provider: string;
  model: string | null;
  attemptNumber: number;
  latencyMs: number;
  errorCode: string;
  continuation: AiProviderFailureContinuation;
};

export type AiProviderFailureNotifier = {
  notify(input: AiProviderFailureAlert): Promise<void>;
};

export type OpenAiSdkPort = unknown;
export type GeminiSdkPort = unknown;
export type ExaSdkPort = unknown;
export type OpenRouterSdkPort = unknown;

export type GeminiClientPort = { client: GeminiSdkPort; model: string };
