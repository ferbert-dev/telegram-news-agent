import type {
  AiProviderFailureAlert,
  AiProviderFailureNotifier,
} from "../ai/ai-provider.contracts.js";
import type { ErrorJournalRecorderPort } from "./operations-application.contracts.js";

/**
 * Puts an AI request that no provider could answer into the error journal.
 *
 * It used to be one chat message per failed attempt: a single slow request sent
 * four, twice a day. An attempt that another provider made good is not an
 * incident, and `ai_provider_attempts` keeps every one. The journal sends one
 * message and opens one GitHub issue per operation and cause, and only counts
 * the repeats.
 */
export class AiProviderFailureJournalAdapter implements AiProviderFailureNotifier {
  constructor(private readonly errorJournal: ErrorJournalRecorderPort) {}

  async notify(input: AiProviderFailureAlert): Promise<void> {
    if (input.continuation !== "request_failed") return;
    const error = new Error(
      `${input.provider} (${input.model ?? "unknown model"}) failed attempt `
        + `${input.attemptNumber} after ${Math.max(0, input.latencyMs)}ms; `
        + `trace ${input.correlationId}`,
    );
    error.name = "AiProviderFailure";
    // The stack would name this adapter, not the cause.
    error.stack = undefined;
    await this.errorJournal.record({
      source: `ai:${input.operation}`,
      code: input.errorCode,
      error,
    });
  }
}
