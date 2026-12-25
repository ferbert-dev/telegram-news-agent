import "reflect-metadata";

import { pathToFileURL } from "node:url";

import { AiProvidersModule } from "../ai/ai-providers.module.js";
import { AI_PROVIDER } from "../ai/ai-provider.tokens.js";
import { EditorialApplicationModule } from "../editorial/editorial-application.module.js";
import { EDITORIAL_WORKFLOW_APPLICATION } from "../editorial/editorial-application.tokens.js";
import type {
  EditorialWorkflowApplicationPort,
  ExcludedTopicPublicationPolicy,
} from "../editorial/editorial-application.contracts.js";
import { EditorialPersistenceModule } from "../editorial/editorial-persistence.module.js";
import type {
  DraftStatus,
  EditorialPersistence,
} from "../editorial/editorial-persistence.contracts.js";
import { EDITORIAL_PERSISTENCE } from "../editorial/editorial-persistence.tokens.js";
import { LegacyEditorialPublicationGateway } from "../editorial/legacy-editorial-publication.gateway.js";
import {
  LegacyEditorialPublicationPolicyGateway,
  type LegacyEditorialPublicationPolicyGatewayDependencies,
} from "../editorial/legacy-editorial-publication-policy.gateway.js";
import { OperationsPersistenceModule } from "../operations/operations-persistence.module.js";
import { createRuntimeApplicationContext } from "../runtime/runtime-bootstrap.js";
import { getTelegramConfig } from "../telegram.js";
import {
  commandReference,
  reportOperatorFailure,
  requiredArgument,
  runOperatorCommand,
  writeLine,
  type OperatorOutput,
} from "./operator-cli.js";

const COMMANDS = [
  "list",
  "preview",
  "approve",
  "reject",
  "publish",
  "reconcile-sent",
  "reconcile-not-sent",
] as const;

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

export type DraftsCommandDependencies = {
  drafts: Pick<
    EditorialPersistence,
    "listDrafts" | "getDraft" | "approveDraft" | "rejectDraft"
  >;
  workflow: Pick<
    EditorialWorkflowApplicationPort,
    "publishApprovedDraft" | "reconcilePublication"
  >;
  telegramConfig?: () => { channelId: string };
  /** Aborted by the topic check when it cannot run at all; see below. */
  signal?: AbortSignal;
  write?: OperatorOutput;
};

function saved<T>(row: T | null | undefined): T {
  if (row == null) throw new Error("The database returned no row for this command");
  return row;
}

/** Runs one command and returns its outcome for the run record. */
export async function executeDraftsCommand(
  command: string | undefined,
  args: readonly string[],
  {
    drafts,
    workflow,
    telegramConfig = getTelegramConfig,
    signal,
    write = writeLine,
  }: DraftsCommandDependencies,
): Promise<string> {
  if (command === "list") {
    const status = args.includes("--status")
      ? requiredArgument(args, "--status")
      : "review";
    // An unknown status finds nothing, so it needs no check of its own.
    for (const draft of await drafts.listDrafts(status as DraftStatus)) {
      write(`${draft.id}\t${draft.status}\t${draft.articles?.title ?? ""}`);
    }
    return "listed";
  }

  const id = requiredArgument(args, "--id");

  if (command === "preview") {
    const draft = await drafts.getDraft(id);
    write(`[${draft.status}] ${draft.articles?.title ?? ""}`);
    write("---");
    write(draft.body);
    write("---");
    return "previewed";
  }

  if (command === "approve") {
    write(`Approved draft ${saved(await drafts.approveDraft(id)).id}.`);
    return "approved";
  }

  if (command === "reject") {
    const reason = args.includes("--reason")
      ? requiredArgument(args, "--reason")
      : null;
    write(`Rejected draft ${saved(await drafts.rejectDraft(id, reason)).id}.`);
    return "rejected";
  }

  if (command === "publish") {
    const { channelId } = telegramConfig();
    let result;
    try {
      result = await workflow.publishApprovedDraft({
        draftId: id,
        channelId,
        publicationPath: "drafts_cli",
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      const wording =
        error instanceof Error ? TELEGRAM_WORDING.get(error.message) : undefined;
      throw wording ? new Error(wording, { cause: error }) : error;
    }
    if (result.status === "published") {
      write(`Published Telegram message ${result.publication.telegram_message_id}.`);
    } else if (result.status === "already_published") {
      write(
        `Draft was already published as message ${result.publication.telegram_message_id}.`,
      );
    } else {
      write(`Draft ${id} was blocked by the excluded-topic policy.`);
    }
    return result.status;
  }

  if (command === "reconcile-sent") {
    const messageId = Number(requiredArgument(args, "--message-id"));
    const { channelId } = telegramConfig();
    const { publication } = await workflow.reconcilePublication({
      draftId: id,
      outcome: "sent",
      channelId,
      messageId,
    });
    write(`Recorded confirmed Telegram message ${saved(publication).telegram_message_id}.`);
    return "reconciled_sent";
  }

  if (command === "reconcile-not-sent") {
    if (requiredArgument(args, "--confirm") !== "TELEGRAM_NOT_SENT") {
      throw new Error("--confirm must be exactly TELEGRAM_NOT_SENT");
    }
    const { draft } = await workflow.reconcilePublication({
      draftId: id,
      outcome: "not-sent",
    });
    write(`Released draft ${saved(draft).id} for a controlled retry.`);
    return "reconciled_not_sent";
  }

  throw new Error(
    "Usage: drafts <list|preview|approve|reject|publish|reconcile-sent|reconcile-not-sent> [--id UUID] [--status STATUS] [--reason TEXT] [--message-id ID] [--confirm TELEGRAM_NOT_SENT]",
  );
}

type PolicyAiProvider = NonNullable<
  LegacyEditorialPublicationPolicyGatewayDependencies["aiProvider"]
>;

const REFUSAL_DECISIONS = new Map<string, "uncertain" | "error">([
  ["excluded_topic_uncertain", "uncertain"],
  ["excluded_topic_classifier_error", "error"],
]);

/**
 * The excluded-topic check, with its AI provider built on first use: every
 * other command, and a channel without excluded topics, needs no AI key.
 *
 * A provider that cannot be built is a mistake in this terminal's environment,
 * not a verdict on the draft. The use case turns an ordinary failure here into
 * a block, which rejects the draft for good, so this one aborts the command
 * instead: nothing is claimed or blocked, and the operator sees the reason.
 */
export function createOnDemandTopicPolicy(
  createAiProvider: () => Promise<PolicyAiProvider>,
  abort: (reason: unknown) => void,
): ExcludedTopicPublicationPolicy {
  return {
    async evaluate(input, signal) {
      let aiProvider: PolicyAiProvider;
      try {
        aiProvider = await createAiProvider();
      } catch (error) {
        abort(error);
        throw error;
      }
      const decision = await new LegacyEditorialPublicationPolicyGateway({
        aiProvider,
      }).evaluate(input, signal);
      if (decision.decision === "allow") return decision;
      // The gateway answers "block" for all three refusals and tells them apart
      // by reason code only, while the use case records the decision. Without
      // this, an expired AI key is stored as "the article is about the topic".
      return {
        ...decision,
        decision: REFUSAL_DECISIONS.get(decision.reasonCode) ?? decision.decision,
      };
    },
  };
}

async function createConfiguredAiProvider(): Promise<PolicyAiProvider> {
  const application = await createRuntimeApplicationContext(
    AiProvidersModule.register(),
  );
  return application.get<PolicyAiProvider>(AI_PROVIDER);
}

export async function runDraftsCli(argv: readonly string[]): Promise<void> {
  const [command, ...args] = argv;
  const cancellation = new AbortController();
  await runOperatorCommand({
    module: {
      module: class DraftsCliModule {},
      imports: [
        EditorialPersistenceModule,
        OperationsPersistenceModule,
        EditorialApplicationModule.register({
          draft: {
            generate: () =>
              Promise.reject(new Error("The drafts command does not write drafts")),
          },
          publication: {
            // The token is read when a message is sent, so that the commands
            // that send nothing work without one.
            publish: (request, signal) =>
              new LegacyEditorialPublicationGateway({
                token: getTelegramConfig().token,
              }).publish(request, signal),
          },
          excludedTopics: createOnDemandTopicPolicy(
            createConfiguredAiProvider,
            (reason) => cancellation.abort(reason),
          ),
        }),
      ],
    },
    kind: "operator_drafts",
    reference: commandReference(command, args, COMMANDS),
    execute: (application) =>
      executeDraftsCommand(command, args, {
        drafts: application.get<EditorialPersistence>(EDITORIAL_PERSISTENCE, {
          strict: false,
        }),
        workflow: application.get<EditorialWorkflowApplicationPort>(
          EDITORIAL_WORKFLOW_APPLICATION,
          { strict: false },
        ),
        signal: cancellation.signal,
      }),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDraftsCli(process.argv.slice(2)).catch(reportOperatorFailure);
}
