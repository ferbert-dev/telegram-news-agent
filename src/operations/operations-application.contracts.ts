export type PipelineLeaseRequest = {
  name: string;
  ownerId: string;
  ttlSeconds?: number;
};

export type PipelineLeaseReleaseRequest = Omit<
  PipelineLeaseRequest,
  "ttlSeconds"
>;

export interface PipelineLeaseApplicationPort {
  acquire(request: PipelineLeaseRequest): Promise<boolean>;
  renew(request: PipelineLeaseRequest): Promise<boolean>;
  release(request: PipelineLeaseReleaseRequest): Promise<boolean>;
}

export type RecordErrorJournalEventInput = {
  source: string;
  error: unknown;
  code?: string;
  kind?: "error" | "dispute";
};

/** Best-effort by contract: implementations and callers both contain errors. */
export interface ErrorJournalRecorderPort {
  record(input: RecordErrorJournalEventInput): Promise<void>;
}

export interface ErrorJournalNotificationPort {
  /** `expired` ends the attempt; nothing is sent after it. */
  notify(
    input: { source: string; code: string; time: string },
    expired?: AbortSignal,
  ): Promise<boolean>;
}
