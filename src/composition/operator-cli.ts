import type { DynamicModule, INestApplicationContext, Type } from "@nestjs/common";

import { AGENT_RUNS_REPOSITORY } from "../operations/operations.tokens.js";
import type { AgentRunsRepositoryPort } from "../operations/operations.interfaces.js";
import { createRuntimeApplicationContext } from "../runtime/runtime-bootstrap.js";
import { failureCause } from "../scheduler/application/run-scheduled-news-once.use-case.js";

/** What the operator commands (`npm run sources`, `drafts`, `pipeline:run`) share. */

export type OperatorOutput = (line: string) => void;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The value after a flag; a following flag is not a value. */
export function requiredArgument(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  const value = index === -1 ? undefined : args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

/**
 * What the run record may say about a command: its name when it is one we know,
 * and an id when it is a real id. Anything else an operator typed stays out.
 */
export function commandReference(
  command: string | undefined,
  args: readonly string[],
  known: readonly string[],
): string {
  if (command === undefined || !known.includes(command)) return "invalid";
  const index = args.indexOf("--id");
  const id = index === -1 ? undefined : args[index + 1];
  return id && UUID.test(id) ? `${command} ${id}` : command;
}

/**
 * Records one command in `management.agent_runs`, where the frozen CLI wrote to
 * Notion. As with scheduled runs, the record never decides whether the command
 * runs, and it holds class names and codes only, never a message.
 */
export async function recordOperatorRun(
  records: AgentRunsRepositoryPort,
  run: { kind: string; reference: string },
  operation: () => Promise<string>,
  warn: OperatorOutput = (line) => process.stderr.write(`${line}\n`),
): Promise<void> {
  const attempt = async <R>(step: string, write: () => Promise<R>): Promise<R | null> => {
    try {
      return await write();
    } catch (error) {
      warn(
        JSON.stringify({
          event: "agent_run_record_failed",
          step,
          cause: failureCause(error),
        }),
      );
      return null;
    }
  };

  const id = await attempt("start", () => records.startAgentRun(run));
  let outcome: string;
  try {
    outcome = await operation();
  } catch (error) {
    if (id) {
      await attempt("finish", () =>
        records.finishAgentRun({ id, status: "failed", errorCode: failureCause(error) }),
      );
    }
    throw error;
  }
  if (id) {
    await attempt("finish", () =>
      records.finishAgentRun({ id, status: "succeeded", outcome }),
    );
  }
}

/** Builds the container, runs one recorded command, and always closes the pool. */
export async function runOperatorCommand(input: {
  module: Type | DynamicModule;
  kind: string;
  reference: string;
  execute: (application: INestApplicationContext) => Promise<string>;
}): Promise<void> {
  const application = await createRuntimeApplicationContext(input.module);
  try {
    await recordOperatorRun(
      application.get<AgentRunsRepositoryPort>(AGENT_RUNS_REPOSITORY, { strict: false }),
      { kind: input.kind, reference: input.reference },
      () => input.execute(application),
    );
  } finally {
    await application.close();
  }
}

/**
 * The use case speaks of a transport-neutral "publication"; the operator reads
 * the words the runbooks quote, which name Telegram.
 */
const TELEGRAM_WORDING = new Map([
  [
    "Publication was rejected; draft was released for retry",
    "Telegram rejected the publication; draft was released for retry",
  ],
  [
    "Publication outcome is unresolved; draft remains in publishing state for manual reconciliation",
    "Telegram publication outcome is unresolved; draft remains in publishing state for manual reconciliation",
  ],
  [
    "Publication outcome is unresolved after the message was accepted; draft remains in publishing state for manual reconciliation",
    "Telegram publication outcome is unresolved after the message was accepted; draft remains in publishing state for manual reconciliation",
  ],
]);

export async function inTelegramWording<T>(publish: () => Promise<T>): Promise<T> {
  try {
    return await publish();
  } catch (error) {
    const wording =
      error instanceof Error ? TELEGRAM_WORDING.get(error.message) : undefined;
    throw wording ? new Error(wording, { cause: error }) : error;
  }
}

/** Only the message reaches the terminal: a stack or a cause can carry more. */
export function reportOperatorFailure(error: unknown): void {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

export const writeLine: OperatorOutput = (line) => {
  process.stdout.write(`${line}\n`);
};
