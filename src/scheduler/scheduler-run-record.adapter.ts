import { failureCause } from "./application/run-scheduled-news-once.use-case.js";
import type {
  SchedulerAuditApplicationPort,
  SchedulerAuditContext,
  SchedulerRunResult,
} from "./scheduler-application.contracts.js";

export const SCHEDULED_RUN_KIND = "scheduled_news";

export type SchedulerRunRecordsPort = {
  startAgentRun(input: { kind: string; reference?: string }): Promise<string>;
  finishAgentRun(input: {
    id: string;
    status: "succeeded" | "failed";
    outcome?: string;
    errorCode?: string;
  }): Promise<boolean>;
};

/**
 * Records each scheduled run in `management.agent_runs`.
 *
 * The record is evidence about the run, never a condition for it. Its
 * predecessor wrote to Notion and refused to run when that write failed, so an
 * outage of a third-party notebook could keep the channel silent. Here a
 * failed write is logged and the run goes on; its result or its own error is
 * returned unchanged.
 *
 * Only class names and codes are stored on failure: raw messages routinely
 * embed provider responses, which can include API keys.
 */
export class SchedulerRunRecordAdapter implements SchedulerAuditApplicationPort {
  constructor(
    private readonly records: SchedulerRunRecordsPort,
    private readonly log: { warn?: (message: string) => void } = console,
  ) {}

  async run<T extends SchedulerRunResult>(
    context: SchedulerAuditContext,
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const id = await this.attempt("start", () =>
      this.records.startAgentRun({
        kind: SCHEDULED_RUN_KIND,
        reference: context.scheduleRunId,
      }),
    );

    let result: T;
    try {
      result = await operation();
    } catch (error) {
      if (id) {
        await this.attempt("finish", () =>
          this.records.finishAgentRun({
            id,
            status: "failed",
            errorCode: failureCause(error),
          }),
        );
      }
      throw error;
    }
    if (id) {
      await this.attempt("finish", () =>
        this.records.finishAgentRun({
          id,
          status: "succeeded",
          outcome: result.status,
        }),
      );
    }
    return result;
  }

  private async attempt<R>(step: string, write: () => Promise<R>): Promise<R | null> {
    try {
      return await write();
    } catch (error) {
      try {
        this.log.warn?.(
          JSON.stringify({
            event: "agent_run_record_failed",
            step,
            cause: failureCause(error),
          }),
        );
      } catch {
        // Observability must not alter the run.
      }
      return null;
    }
  }
}
