import "reflect-metadata";

import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

import type { FallbackAiProvider } from "../ai/ai-provider-composition.js";
import { AiProvidersModule } from "../ai/ai-providers.module.js";
import { AI_PROVIDER } from "../ai/ai-provider.tokens.js";
import { getTypedGeminiProviderConfig } from "../ai/providers/gemini.provider.js";
import { getTypedOpenAiProviderConfig } from "../ai/providers/openai.provider.js";
import { getNewsEditor } from "../editorial/news-editor.js";
import { buildCorroborationSearchPort } from "../editorial/corroboration/fact-search.factory.js";
import { FactPlanService } from "../editorial/corroboration/fact-plan.service.js";
import { EditorialApplicationModule } from "../editorial/editorial-application.module.js";
import { EDITORIAL_WORKFLOW_APPLICATION } from "../editorial/editorial-application.tokens.js";
import type {
  EditorialWorkflowApplicationPort,
  GenerateReviewDraftInput,
} from "../editorial/editorial-application.contracts.js";
import { EditorialPersistenceModule } from "../editorial/editorial-persistence.module.js";
import type { EditorialPersistence } from "../editorial/editorial-persistence.contracts.js";
import { EDITORIAL_PERSISTENCE } from "../editorial/editorial-persistence.tokens.js";
import { LegacyEditorialDraftGatewayModule } from "../editorial/legacy-editorial-draft.module.js";
import { LegacyEditorialPublicationGateway } from "../editorial/legacy-editorial-publication.gateway.js";
import { LegacyEditorialPublicationPolicyGateway } from "../editorial/legacy-editorial-publication-policy.gateway.js";
import { OperationsApplicationModule } from "../operations/operations-application.module.js";
import { PIPELINE_LEASE_APPLICATION } from "../operations/operations-application.tokens.js";
import type { PipelineLeaseApplicationPort } from "../operations/operations-application.contracts.js";
import { OperationsPersistenceModule } from "../operations/operations-persistence.module.js";
import { PersistenceFacadeModule } from "../persistence/persistence-facade.module.js";
import { LEGACY_PERSISTENCE } from "../persistence/legacy-persistence.tokens.js";
import type { LegacyPersistence } from "../persistence/legacy-persistence.contracts.js";
import { buildArticleContentPort } from "../research/content/article-content.factory.js";
import type {
  ResearchExecutionGateway,
  ResearchJsonObject,
} from "../research/research-gateway.contracts.js";
import { RESEARCH_EXECUTION_GATEWAY } from "../research/research-gateway.tokens.js";
import { TypedResearchExecutionGatewayModule } from "../research/typed-research-execution.module.js";
import {
  buildDraftEvidence,
  type ResearchSelection,
} from "../scheduler/typed-scheduler-news-workflow.adapter.js";
import {
  newsSettingsSnapshot,
  normalizeNewsSettings,
} from "../settings/domain/news-settings.js";
import { getTelegramConfig } from "../telegram/transport/telegram-bot-api.client.js";
import { LateBoundPortRegistry } from "./late-bound-port.js";
import {
  inTelegramWording,
  reportOperatorFailure,
  runOperatorCommand,
  writeLine,
  type OperatorOutput,
} from "./operator-cli.js";

/** The lease `/news` and the scheduler take, so that only one of them runs. */
const LEASE_NAME = "daily-news-pipeline";
const LEASE_TTL_SECONDS = 15 * 60;

export type PipelineCommand = {
  query: string;
  keywords: string[];
  windowHours: number;
  approvalPolicy: "manual" | "automatic";
};

/** Reads the arguments and APPROVAL_POLICY exactly as the frozen command does. */
export function parsePipelineCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): PipelineCommand {
  const value = (flag: string, fallback: string): string | undefined => {
    const index = args.indexOf(flag);
    return index === -1 ? fallback : args[index + 1];
  };
  const windowHours = Number(value("--window-hours", "48"));
  if (!Number.isFinite(windowHours) || windowHours <= 0) {
    throw new Error("--window-hours must be a positive number");
  }
  const keywords = value("--keywords", "AI,model,research,agent");
  if (keywords === undefined) throw new Error("--keywords requires a value");
  const approvalPolicy = (env.APPROVAL_POLICY || "manual").trim().toLowerCase();
  if (approvalPolicy !== "manual" && approvalPolicy !== "automatic") {
    throw new Error("APPROVAL_POLICY must be manual or automatic");
  }
  return {
    query: value("--query", "") || "important AI developments",
    keywords: keywords
      .split(",")
      .map((keyword) => keyword.trim())
      .filter(Boolean),
    windowHours,
    approvalPolicy,
  };
}

export type PipelineCommandDependencies = {
  research: ResearchExecutionGateway;
  workflow: Pick<
    EditorialWorkflowApplicationPort,
    "generateReviewDraft" | "publishApprovedDraft"
  >;
  drafts: Pick<EditorialPersistence, "approveDraft">;
  lease: PipelineLeaseApplicationPort;
  telegramConfig?: () => { channelId: string };
  heartbeatIntervalMs?: number;
  write?: OperatorOutput;
};

/** Holds the lease while `operation` runs and tells it when the lease is gone. */
async function withPipelineLease<T>(
  lease: PipelineLeaseApplicationPort,
  intervalMs: number,
  operation: (owner: { ownerId: string; assertOwned: () => void }) => Promise<T>,
): Promise<T> {
  const request = {
    name: LEASE_NAME,
    ownerId: randomUUID(),
    ttlSeconds: LEASE_TTL_SECONDS,
  };
  if (!(await lease.acquire(request))) {
    throw new Error(`Pipeline "${LEASE_NAME}" is already running`);
  }

  let lost: Error | null = null;
  let renewal: Promise<void> | null = null;
  const renew = async (): Promise<void> => {
    try {
      if (!(await lease.renew(request))) {
        lost = new Error(`Pipeline lease "${LEASE_NAME}" ownership was lost`);
      }
    } catch (error) {
      lost = new Error(`Pipeline lease "${LEASE_NAME}" could not be renewed`, {
        cause: error,
      });
    } finally {
      renewal = null;
    }
  };
  const timer = setInterval(() => {
    if (!lost) renewal ??= renew();
  }, intervalMs);
  timer.unref();
  const assertOwned = (): void => {
    if (lost) throw lost;
  };

  try {
    return await operation({ ownerId: request.ownerId, assertOwned });
  } finally {
    clearInterval(timer);
    await renewal;
    // An unreleased lease expires by itself; it must not hide the outcome.
    await lease.release(request).catch(() => undefined);
    // A lost lease refuses a finished draft, and explains a failed one.
    assertOwned();
  }
}

/** Runs one news search and returns its outcome for the run record. */
export async function executePipelineCommand(
  command: PipelineCommand,
  {
    research,
    workflow,
    drafts,
    lease,
    telegramConfig = getTelegramConfig,
    heartbeatIntervalMs = (LEASE_TTL_SECONDS * 1_000) / 3,
    write = writeLine,
  }: PipelineCommandDependencies,
): Promise<string> {
  // Read first: a run that cannot publish must not pay for research.
  const channelId =
    command.approvalPolicy === "automatic" ? telegramConfig().channelId : null;
  // Default settings and no channel, as before: the command is not a run of the
  // configured channel, so its topics and feature flags do not apply here.
  const settings = normalizeNewsSettings(undefined);
  const settingsSnapshot = newsSettingsSnapshot(settings) as ResearchJsonObject;

  const { found, generated } = await withPipelineLease(
    lease,
    heartbeatIntervalMs,
    async ({ ownerId, assertOwned }) => {
      const found = await research.execute({
        input: {
          query: command.query,
          keywords: command.keywords,
          windowHours: command.windowHours,
          newsSettings: settingsSnapshot,
        },
      });
      assertOwned();
      const generated = await workflow.generateReviewDraft({
        article: found.selected.article,
        // Research never selects an article without evidence text.
        evidence: buildDraftEvidence(found.selected as ResearchSelection),
        allowUnverified: !found.selected.source.is_primary,
        lease: { name: LEASE_NAME, ownerId },
        languageCode: settings.languageCode as GenerateReviewDraftInput["languageCode"],
        settingsSnapshot,
      });
      return { found, generated };
    },
  );

  const draftId = generated.draft.id;
  let event = "pipeline_review_ready";
  let messageId: number | null = null;
  if (channelId !== null) {
    await drafts.approveDraft(draftId);
    const { publication } = await inTelegramWording(() =>
      workflow.publishApprovedDraft({
        draftId,
        channelId,
        publicationPath: "automatic",
      }),
    );
    event = publication ? "pipeline_published" : "pipeline_blocked_by_policy";
    messageId = publication?.telegram_message_id ?? null;
  }

  write(
    JSON.stringify(
      {
        event,
        run_id: found.runId,
        article_id: found.selected.article.id,
        draft_id: draftId,
        approval_policy: command.approvalPolicy,
        telegram_message_id: messageId,
        feed_errors: found.feedErrors,
        ai_provider: generated.generation.output?.selectedProvider,
        ai_model: generated.generation.output?.selectedModel,
      },
      null,
      2,
    ),
  );
  write("\n--- PREVIEW ---\n");
  write(generated.draft.body);
  return event;
}

/** The research and editorial graph of the bot, without its workers. */
function pipelineModule(env: NodeJS.ProcessEnv = process.env) {
  // Taken as instances by `register()` below, but built by the container.
  const ports = new LateBoundPortRegistry();
  const persistence = ports.create<LegacyPersistence>("legacy-persistence");
  const ai = ports.create<FallbackAiProvider>("ai-provider");
  const factSearch = buildCorroborationSearchPort(env);

  return {
    module: class PipelineCliModule {},
    imports: [
      PersistenceFacadeModule,
      EditorialPersistenceModule,
      OperationsPersistenceModule,
      OperationsApplicationModule,
      AiProvidersModule.register({ env, attemptRepository: persistence.port as never }),
      TypedResearchExecutionGatewayModule.register({
        aiProvider: ai.port,
        articleContent: buildArticleContentPort(env),
      }),
      EditorialApplicationModule.register({
        // No editorial pass: it is a feature of a channel, and there is none.
        draftModule: LegacyEditorialDraftGatewayModule.register({
          aiProvider: ai.port,
          model:
            getTypedOpenAiProviderConfig(env)?.model ?? getTypedGeminiProviderConfig(env)?.model ?? "",
          repository: persistence.port as never,
          editor: getNewsEditor(env),
          factPlan: new FactPlanService(),
          ...(factSearch ? { factSearch } : {}),
        }),
        publication: {
          // Read when a message is sent: a manual run needs no token.
          publish: (request, signal) =>
            new LegacyEditorialPublicationGateway({
              token: getTelegramConfig().token,
            }).publish(request, signal),
        },
        excludedTopics: new LegacyEditorialPublicationPolicyGateway({
          aiProvider: ai.port as never,
        }),
      }),
    ],
    providers: [
      {
        provide: Symbol("PIPELINE_CLI_PORTS"),
        inject: [LEGACY_PERSISTENCE, AI_PROVIDER],
        useFactory: (repository: LegacyPersistence, provider: FallbackAiProvider) => {
          persistence.bind(repository);
          ai.bind(provider);
          ports.assertAllBound();
          return true;
        },
      },
    ],
  };
}

export async function runPipelineCli(args: readonly string[]): Promise<void> {
  const command = parsePipelineCommand(args);
  await runOperatorCommand({
    module: pipelineModule(),
    kind: "operator_pipeline",
    reference: command.approvalPolicy,
    execute: (application) =>
      executePipelineCommand(command, {
        research: application.get<ResearchExecutionGateway>(RESEARCH_EXECUTION_GATEWAY, {
          strict: false,
        }),
        workflow: application.get<EditorialWorkflowApplicationPort>(
          EDITORIAL_WORKFLOW_APPLICATION,
          { strict: false },
        ),
        drafts: application.get<EditorialPersistence>(EDITORIAL_PERSISTENCE, {
          strict: false,
        }),
        lease: application.get<PipelineLeaseApplicationPort>(PIPELINE_LEASE_APPLICATION, {
          strict: false,
        }),
      }),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runPipelineCli(process.argv.slice(2)).catch(reportOperatorFailure);
}
