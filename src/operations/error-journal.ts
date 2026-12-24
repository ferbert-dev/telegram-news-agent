import { createHash } from "node:crypto";

import type {
  ErrorJournalNotificationPort,
  ErrorJournalRecorderPort,
  RecordErrorJournalEventInput,
} from "./operations-application.contracts.js";
import type {
  ManagementEventsRepositoryPort,
  PersistManagementEventInput,
} from "./operations.interfaces.js";

export const ERROR_JOURNAL_MESSAGE_LIMIT = 4_096;
export const ERROR_JOURNAL_STACK_LIMIT = 16_384;
export const ERROR_JOURNAL_FRAME_LIMIT = 5;
export const ERROR_JOURNAL_DEADLINE_MS = 10_000;

// No word boundary in front: Bot API URLs carry the token as `/bot<token>/`.
const TELEGRAM_TOKEN = /(?<!\d)\d{6,12}(?::|%3A)[A-Za-z0-9_-]{20,}/giu;
const API_KEY = /\b(?:sk|exa)[-_][A-Za-z0-9][A-Za-z0-9_-]{15,}\b/giu;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu;
const POSTGRES_PASSWORD = /(\bpostgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s]+(@)/giu;
// A whole stack-frame line, so text quoted in a message is not taken for code.
const OWN_FRAME =
  /^\s+at (?:[^\n]*\()?(?:file:\/\/)?\/(?:[^\s():]*\/)?((?:src|dist)\/[A-Za-z0-9._/-]+\.(?:ts|js)):(\d+):\d+\)?$/gmu;

/**
 * The only codes that may leave the database. They end up in the title of a
 * public GitHub issue, and an arbitrary `error.code` can hold anything a
 * provider or a library put there. An unknown one is reported as
 * `unexpected_error` and kept, redacted, in the private message.
 */
const PUBLIC_CODES: ReadonlySet<string> = new Set([
  "admin_delivery_failed",
  "ai_providers_exhausted",
  "authentication_failed",
  "claim_lost",
  "claim_not_owned",
  "curation_not_configured",
  "draft_validation_failed",
  "exa_daily_content_cap",
  "exa_daily_fact_search_cap",
  "exa_daily_search_cap",
  "failure_ledger_unavailable",
  "invalid_candidate_ids",
  "invalid_response",
  "invalid_schema",
  "model_refusal",
  "network_error",
  "news_job_failed",
  "non_retryable_update",
  "notification_failed",
  "pipeline_busy",
  "poll_failed",
  "provider_failed",
  "provider_unavailable",
  "publication_unresolved",
  "quota_exhausted",
  "rate_limited",
  "research_evidence_unavailable",
  "research_failed",
  "review_delivery_failed",
  "runtime_start_failed",
  "runtime_unhandled_error",
  "schedule_pause_failed",
  "scheduled_run_failed",
  "scheduler_unavailable",
  "schema_validation_failed",
  "story_deduplication_unavailable",
  "excluded_topic_check_unavailable",
  "structured_output_missing",
  "timeout",
  "upstream_unavailable",
  "usage_write_failed",
  "worker_iteration_failed",
  // Node system errors
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
]);
/** PostgreSQL error codes: five characters, the first two a class number. */
const SQLSTATE = /^(?:0[0-9A-Z]|[1-5][0-9A-Z]|P0|XX)[0-9A-Z]{3}$/u;
const UNKNOWN_CODE = "unexpected_error";

function cap(value: string, maximum: number): string {
  return value.length <= maximum ? value : value.slice(0, maximum);
}

export function redactErrorJournalText(value: unknown, maximum: number): string {
  const redacted = String(value ?? "")
    .replace(POSTGRES_PASSWORD, "$1[REDACTED_PASSWORD]$2")
    .replace(TELEGRAM_TOKEN, "[REDACTED_TELEGRAM_TOKEN]")
    .replace(API_KEY, "[REDACTED_API_KEY]")
    .replace(BEARER_TOKEN, "Bearer [REDACTED_TOKEN]");
  return cap(redacted, maximum);
}

function errorName(error: unknown): string {
  const candidate = error instanceof Error ? error.name : "UnknownError";
  const normalized = candidate.replace(/[^A-Za-z0-9_.:-]+/gu, "_").slice(0, 64);
  return /^[A-Za-z0-9]/u.test(normalized) ? normalized : "UnknownError";
}

function eventSource(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/gu, "_")
    .replace(/^[^a-z0-9]+/u, "")
    .slice(0, 64);
  return normalized || "unknown";
}

function eventCode(error: unknown, explicit: string | undefined): string {
  const fromError = (error as { code?: unknown } | null)?.code;
  const candidate = explicit ?? fromError;
  return publicErrorCode(candidate);
}

/** Also applied by ops/error-journal-watchdog.sh to what it is about to publish. */
export function publicErrorCode(candidate: unknown): string {
  if (typeof candidate !== "string") return UNKNOWN_CODE;
  return PUBLIC_CODES.has(candidate) || SQLSTATE.test(candidate)
    ? candidate
    : UNKNOWN_CODE;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  const rendered = String(error ?? "Unknown error");
  return rendered || "Unknown error";
}

/**
 * The frames without the message V8 puts in front of them. A message can span
 * lines and imitate a frame, so where it cannot be told apart -- it was changed
 * after the error was created -- there are no frames.
 */
function stackFrames(error: unknown): string | null {
  const { stack, message } = (error ?? {}) as { stack?: unknown; message?: unknown };
  if (typeof stack !== "string" || typeof message !== "string") return null;
  const start = message === "" ? 0 : stack.indexOf(message);
  if (start < 0) return null;
  const end = stack.indexOf("\n", start + message.length);
  return end < 0 ? null : stack.slice(end + 1) || null;
}

function errorStack(error: unknown): string | null {
  const frames = stackFrames(error);
  return frames && (redactErrorJournalText(frames, ERROR_JOURNAL_STACK_LIMIT) || null);
}

export function ownErrorStackFrames(error: unknown): string[] {
  const stack = stackFrames(error);
  if (stack === null) return [];
  const frames: string[] = [];
  for (const match of stack.matchAll(OWN_FRAME)) {
    const rawPath = match[1];
    const line = match[2];
    if (!rawPath || !line || rawPath.includes("..")) continue;
    if (match[0].includes("node_modules")) continue;
    const path = rawPath
      .replace(/^dist\//u, "src/")
      .replace(/\.js$/u, ".ts");
    const frame = `${path}:${line}`;
    if (!frames.includes(frame)) frames.push(frame);
    if (frames.length === ERROR_JOURNAL_FRAME_LIMIT) break;
  }
  return frames;
}

export function errorJournalFingerprint(input: {
  source: string;
  error: unknown;
  code?: string;
}): string {
  const source = eventSource(input.source);
  const code = eventCode(input.error, input.code);
  const material = JSON.stringify([
    source,
    errorName(input.error),
    code,
    ownErrorStackFrames(input.error),
  ]);
  return createHash("sha256").update(material).digest("hex");
}

export function prepareErrorJournalEvent(
  input: RecordErrorJournalEventInput,
): PersistManagementEventInput {
  const source = eventSource(input.source);
  const code = eventCode(input.error, input.code);
  const originalCode =
    input.code ?? (input.error as { code?: unknown } | null)?.code;
  const detail =
    (code === UNKNOWN_CODE && typeof originalCode === "string"
      ? `[${originalCode}] `
      : "") + errorMessage(input.error);
  return {
    fingerprint: errorJournalFingerprint({
      source,
      error: input.error,
      code,
    }),
    kind: input.kind ?? "error",
    source,
    code,
    message:
      redactErrorJournalText(detail, ERROR_JOURNAL_MESSAGE_LIMIT) ||
      "Unknown error",
    stack: errorStack(input.error),
  };
}

export class ErrorJournalRecorder implements ErrorJournalRecorderPort {
  constructor(
    private readonly events: ManagementEventsRepositoryPort,
    private readonly notification: ErrorJournalNotificationPort,
    private readonly log: { warn?: (message: string) => void } = console,
    private readonly deadlineMs = ERROR_JOURNAL_DEADLINE_MS,
  ) {}

  /**
   * Never rejects, and never outlasts its deadline: a fatal error is recorded
   * before shutdown starts, and an unreachable database must not hold that up.
   */
  async record(input: RecordErrorJournalEventInput): Promise<void> {
    const expired = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired.abort();
        resolve();
      }, this.deadlineMs);
    });
    await Promise.race([this.write(input, expired.signal), deadline]);
    clearTimeout(timer);
  }

  /** The repository bounds each query; an expired write starts nothing more. */
  private async write(
    input: RecordErrorJournalEventInput,
    expired: AbortSignal,
  ): Promise<void> {
    try {
      const event = prepareErrorJournalEvent(input);
      const recorded = await this.events.recordManagementEvent(event);
      if (recorded.notified || expired.aborted) return;
      // Claimed in the database, so that a failed delivery is tried again on a
      // later occurrence and two concurrent ones still send a single message.
      if (!(await this.events.claimManagementEventNotification(recorded.id))) return;
      if (expired.aborted) return;
      const notified = await this.notification.notify(
        {
          source: event.source,
          code: event.code,
          time: recorded.firstSeenAt,
        },
        expired,
      );
      if (notified && !expired.aborted) {
        await this.events.markManagementEventNotified(recorded.id);
      }
    } catch {
      // Recording is observability, never a new failure mode. Deliberately do
      // not include the caught error: database and transport errors can echo
      // the redacted input or credentials in connection strings.
      try {
        this.log.warn?.(
          JSON.stringify({ event: "error_journal_record_failed" }),
        );
      } catch {
        // Even a hostile logger must not alter the work being observed.
      }
    }
  }
}

export const NOOP_ERROR_JOURNAL_RECORDER: ErrorJournalRecorderPort = {
  async record() {},
};
