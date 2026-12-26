import type { EditorialDraftGenerationResult } from "./editorial-application.contracts.js";
import type {
  EditorialDraftGateway,
  EditorialEvidence,
  GenerateReviewDraftInput,
} from "./editorial-application.contracts.js";
import {
  generateDraft as legacyGenerateDraft,
  validateGroundedDraft as legacyValidateGroundedDraft,
} from "../draft.js";
import { measureEditorialSimilarity as legacyMeasureEditorialSimilarity } from "../editorial-enrichment.js";
import type { CreateReviewDraftInput } from "./editorial-persistence.contracts.js";
import type { RecordAiUsageInput } from "../usage/usage-persistence.contracts.js";
import type {
  ArticleTopicAssignment,
  ArticleTopicAssignmentSource,
} from "../research/research-persistence.contracts.js";
import type { EvidenceCorroborationService } from "./corroboration/evidence-corroboration.service.js";
import type {
  FactPlanInput,
  FactPlanOutcome,
  FactPlanService,
} from "./corroboration/fact-plan.service.js";
import { errorCodeOf } from "./corroboration/error-code.js";
import { factSearchCorroborationPort } from "./corroboration/fact-search.adapter.js";
import type { CorroborationSearchPort } from "./corroboration/evidence-corroboration.contracts.js";
import type {
  EditorialEnrichmentService,
} from "./enrichment/editorial-enrichment.service.js";
import type {
  EditorialEnrichmentPorts,
  EnrichedArticle,
} from "./enrichment/editorial-enrichment.contracts.js";

/**
 * The legacy seam for the typed editorial pass, in the file that is allowed to
 * hold one. Grounding stays the single implementation production already uses.
 */
export const LEGACY_EDITORIAL_ENRICHMENT_PORTS: EditorialEnrichmentPorts = {
  validateDraft: legacyValidateGroundedDraft as EditorialEnrichmentPorts["validateDraft"],
  measureSimilarity:
    legacyMeasureEditorialSimilarity as EditorialEnrichmentPorts["measureSimilarity"],
};
import { linklessProse, withSourceBlock } from "./single-source.js";
import { appendTopicHashtags, renderTopicHashtags } from "./topic-hashtags.js";
import { validateMessage } from "../telegram/transport/telegram-bot-api.client.js";

const ARTICLE_TAGS_FEATURE_KEY = "article_tags";
const EDITORIAL_ENRICHMENT_FEATURE_KEY = "editorial_enrichment";

type NewsSettingsSnapshot = {
  channelId?: string | null;
  languageCode?: string;
};

type FeatureFlagRow = {
  feature_key?: string;
  state?: string;
};

type ArticleTag = {
  code: string;
  label?: string;
  description?: string;
};

type ArticleTagging = {
  state: "off" | "collect" | "enabled";
  catalog: ArticleTag[];
};

type LegacyDraftRepository = {
  getNewsFeatureFlags?: (channelId: string) => Promise<FeatureFlagRow[]>;
  listEnabledArticleTags?: (languageCode: string) => Promise<ArticleTag[]>;
  createReviewDraft: (draft: CreateReviewDraftInput) => Promise<unknown>;
  recordAiUsage?: (input: RecordAiUsageInput) => Promise<unknown>;
};

type LegacyGenerateDraftResult = {
  draft: {
    telegramText: string;
    [key: string]: unknown;
  };
  baselineDraft: unknown;
  enrichedDraft: unknown | null;
  editorialEnrichment: unknown;
  saved: {
    article_id: string;
    body: string;
    model: string | null;
    prompt_version: string | null;
    reviewer_notes: string | null;
    lease_name?: string | null;
    lease_owner_id?: string | null;
    topic_assignments?: ArticleTopicAssignment[] | null;
    topic_assignment_source?: ArticleTopicAssignmentSource | null;
    topic_assigned_model?: string | null;
  };
  provider: string;
  model: string;
};

type GenerateDraftFunction = (
  args: {
    aiProvider: unknown;
    client?: unknown;
    model: string;
    repository: LegacyDraftRepository;
    article: GenerateReviewDraftInput["article"];
    evidence: GenerateReviewDraftInput["evidence"];
    allowUnverified?: boolean;
    lease?: GenerateReviewDraftInput["lease"];
    languageCode: GenerateReviewDraftInput["languageCode"];
    newsSettings?: unknown;
    editor?: unknown;
    articleTagging: ArticleTagging;
    editorialEnrichment: { state: "off" | "collect" | "enabled" };
  },
  signal?: AbortSignal,
) => Promise<LegacyGenerateDraftResult>;

function featureState(row: unknown): "off" | "collect" | "enabled" {
  if (!row || typeof row !== "object") {
    return "off";
  }
  const state = (row as { state?: unknown }).state;
  return state === "collect" || state === "enabled" ? state : "off";
}

function buildGenerationRepositoryFacade(
  repository: LegacyDraftRepository,
  usageEvents: RecordAiUsageInput[],
) {
  return new Proxy(repository, {
    get(target, property) {
      if (property === "createReviewDraft") {
        return async (draft: CreateReviewDraftInput) => {
          return {
            id: `legacy-generated-draft-${draft.article_id}`,
            article_id: draft.article_id,
            body: draft.body,
            status: "review",
            model: draft.model ?? null,
            prompt_version: draft.prompt_version ?? null,
            reviewer_notes: draft.reviewer_notes ?? null,
            // The topic fields are passed through, not dropped.
            //
            // This proxy answers `createReviewDraft` with a synthetic row --
            // legacy composes the draft and this gateway returns it to be
            // saved, so nothing is persisted here. The first version of that
            // row omitted the topic fields, so everything legacy had just
            // worked out about tagging died at the seam: the caller read
            // `saved.topic_assignments`, found undefined, and wrote an empty
            // array. On the stage that showed as article tagging switched on,
            // a full catalogue of 15 taggable topics, and `article_topics`
            // empty for every article.
            //
            // A seam that answers with a fixed shape silently drops whatever
            // the shape forgot.
            topic_assignments: draft.topic_assignments ?? null,
            topic_assignment_source: draft.topic_assignment_source ?? null,
            topic_assigned_model: draft.topic_assigned_model ?? null,
            approved_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          } as const;
        };
      }
      if (property === "recordAiUsage") {
        return async (usage: RecordAiUsageInput) => {
          usageEvents.push(usage);
          return {
            id: `legacy-usage-${usage.operation ?? "editorial"}`,
            provider: usage.provider,
            provider_response_id: usage.providerResponseId ?? null,
            model: usage.model,
            operation: usage.operation,
            telegram_channel_id: usage.telegramChannelId ?? null,
            search_run_id: usage.searchRunId ?? null,
            article_id: usage.articleId ?? null,
            input_tokens: usage.inputTokens ?? 0,
            cached_input_tokens: usage.cachedInputTokens ?? 0,
            output_tokens: usage.outputTokens ?? 0,
            reasoning_tokens: usage.reasoningTokens ?? 0,
            web_search_calls: usage.webSearchCalls ?? 0,
            estimated_cost_usd: usage.estimatedCostUsd ?? null,
            pricing_snapshot: usage.pricingSnapshot ?? null,
            created_at: new Date().toISOString(),
          } as never;
        };
      }

      const value = Reflect.get(target, property, repository);
      if (typeof value !== "function") {
        return value;
      }
      return value.bind(target);
    },
  });
}

function extractFeatureRows(value: unknown): FeatureFlagRow[] {
  if (!value || typeof value !== "object") return [];
  if (!Object.prototype.hasOwnProperty.call(value, "featureFlags")) return [];
  const candidate = (value as { featureFlags?: unknown }).featureFlags;
  return Array.isArray(candidate) ? (candidate as FeatureFlagRow[]) : [];
}

function buildEffectiveNewsSettings(
  settingsSnapshot: unknown,
  fallbackChannelId: string | null | undefined,
  fallbackLanguageCode: GenerateReviewDraftInput["languageCode"],
): NewsSettingsSnapshot {
  const base =
    settingsSnapshot && typeof settingsSnapshot === "object"
      ? (settingsSnapshot as NewsSettingsSnapshot)
      : {};
  const effectiveChannelId = base.channelId ?? fallbackChannelId ?? null;
  const effectiveLanguageCode = base.languageCode ?? fallbackLanguageCode;
  if (
    (base.channelId ?? null) === effectiveChannelId &&
    (base.languageCode ?? null) === effectiveLanguageCode
  ) {
    return base;
  }
  return {
    ...base,
    channelId: effectiveChannelId,
    languageCode: effectiveLanguageCode,
  };
}

async function resolveFeatureFlags(
  channelId: string | null | undefined,
  provided: unknown,
  repository: LegacyDraftRepository,
): Promise<FeatureFlagRow[]> {
  if (Array.isArray(provided)) {
    return provided as FeatureFlagRow[];
  }
  if (!provided || typeof provided !== "object") {
    const loadFeatureFlags = repository.getNewsFeatureFlags;
    if (channelId && typeof loadFeatureFlags === "function") {
      return loadFeatureFlags(channelId);
    }
    return [];
  }
  if (Object.prototype.hasOwnProperty.call(
    provided as object | null | undefined,
    "featureFlags",
  )) {
    const featureFlags = extractFeatureRows(provided);
    if (featureFlags.length > 0 || Array.isArray((provided as { featureFlags?: unknown }).featureFlags)) {
      return featureFlags;
    }
  }
  const loadFeatureFlags = repository.getNewsFeatureFlags;
  if (channelId && typeof loadFeatureFlags === "function") {
    return loadFeatureFlags(channelId);
  }
  return [];
}

async function resolveArticleTagging(
  settings: NewsSettingsSnapshot,
  repository: LegacyDraftRepository,
  featureFlags: FeatureFlagRow[],
): Promise<ArticleTagging> {
  const channelId = settings?.channelId ?? null;
  if (!channelId) return { state: "off", catalog: [] };

  const state = featureState(
    featureFlags.find((row) => row?.feature_key === ARTICLE_TAGS_FEATURE_KEY),
  );
  if (state === "off") {
    return { state, catalog: [] };
  }
  if (typeof repository.listEnabledArticleTags !== "function") {
    throw new Error("Article tag catalog is unavailable");
  }

  const catalog = await repository.listEnabledArticleTags(
    String(settings.languageCode ?? "en"),
  );
  if (!Array.isArray(catalog) || catalog.length === 0) {
    throw new Error("No enabled article tags are configured");
  }
  return { state, catalog };
}

function resolveEditorialEnrichment(
  featureFlags: FeatureFlagRow[],
  settings: NewsSettingsSnapshot,
) {
  if (!settings?.channelId) {
    return { state: "off" as const };
  }
  return {
    state: featureState(
      featureFlags.find(
        (row) => row?.feature_key === EDITORIAL_ENRICHMENT_FEATURE_KEY,
      ),
    ),
  };
}

export type LegacyEditorialDraftGatewayDependencies = {
  aiProvider?: unknown;
  client?: unknown;
  model: string;
  repository: LegacyDraftRepository;
  editor?: unknown;
  /**
   * Both optional. Absent, the gateway behaves exactly as it did before
   * corroboration existed -- which is what keeps this change safe to deploy
   * before it is switched on anywhere.
   */
  factPlan?: FactPlanService;
  corroboration?: EvidenceCorroborationService;
  /**
   * Optional, like the two above: absent, the article is the baseline and the
   * gateway behaves as it did before a typed editorial pass existed.
   */
  enrichment?: EditorialEnrichmentService;
  /**
   * Where corroboration looks. Absent, it goes through the provider cascade's
   * `searchFact`, which reaches the frozen Exa provider -- and that one keeps
   * at most one result per search and only from a fixed list of hosts.
   */
  factSearch?: CorroborationSearchPort;
  /**
   * Where the two per-run diagnostic lines go. Defaults to the console, the
   * same pattern the research gateway uses, so production's container log
   * carries them and a check can capture them.
   */
  log?: Pick<Console, "info">;
};

/** Any unverified item makes the whole set unverified, as draft.js decides it. */
function isUnverified(evidence: readonly { verificationStatus?: string | null }[]): boolean {
  return evidence.some(
    (item) => (item.verificationStatus ?? "") === "unverified_community",
  );
}

/**
 * What happened to corroboration on one run, in a form that survives it.
 *
 * Before this existed, "did Exa run for this article, and if not why?" had no
 * answer anywhere: the plan swallowed its failures as an empty list, each
 * failed search was skipped silently, and the gateway's own catch fell back
 * without a trace. Three thin posts in one day could not be explained from
 * production data. This is written to the container log and into
 * reviewer_notes, so the next one can.
 *
 * Codes and counts only -- never messages, queries or source text.
 */
type CorroborationSummary = {
  /** `not_configured` when the gateway was built without a planner. */
  fact_plan: "not_configured" | FactPlanOutcome["outcome"];
  fact_plan_error: string | null;
  requests: number;
  /** Which port executed the searches; null when none ran. */
  search_port: "exa" | "provider_cascade" | null;
  status: "not_run" | "not_needed" | "corroborated" | "uncorroborated" | "error";
  error: string | null;
  searches: number;
  failed_searches: number;
  search_errors: string[];
  publishers: number;
  /** Publisher hosts, e.g. reuters.com: public names, and the useful part. */
  strong_publishers: string[];
  evidence_added: boolean;
};

async function planFacts(
  service: FactPlanService,
  input: FactPlanInput,
): Promise<FactPlanOutcome> {
  if (typeof service.planWithOutcome === "function") return service.planWithOutcome(input);
  // A planner that only implements plan() -- older fakes, or a replacement --
  // still works; it just cannot tell a failure from an empty answer.
  const requests = await service.plan(input);
  return { requests, outcome: requests.length ? "requests" : "empty", errorCode: null };
}

function articleIdOf(article: unknown): string | number | null {
  const id = (article as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

/**
 * The kind of failure a pass diagnostic names, without the detail after it.
 *
 * Diagnostics such as `provider_failed: <provider message>` can quote whatever
 * the provider sent back. reviewer_notes keeps the full text, as it already
 * did; the log line keeps only the leading code.
 */
function diagnosticCode(diagnostic: unknown): string | null {
  if (typeof diagnostic !== "string" || !diagnostic) return null;
  const head = (diagnostic.split(":")[0] ?? "").trim();
  return /^[A-Za-z0-9_ -]{1,64}$/.test(head) ? head.replace(/[ -]/g, "_") : "other";
}

/** Adds the corroboration summary to notes that are already JSON; never invents notes. */
function withCorroborationNotes(
  notes: string | null | undefined,
  summary: CorroborationSummary,
): string | null {
  if (!notes) return notes ?? null;
  try {
    const parsed = JSON.parse(notes) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return notes;
    return JSON.stringify({
      ...(parsed as Record<string, unknown>),
      evidence_corroboration: summary,
    });
  } catch {
    // Unparseable notes are legacy's to own, as in withEnrichmentNotes.
    return notes;
  }
}

type EditorialPassResult = {
  draft: EnrichedArticle | null;
  body: string | null;
  summary: Record<string, unknown>;
};

/**
 * Replaces the `editorial_enrichment` block legacy wrote with what actually
 * happened, leaving the rest of its reviewer notes untouched.
 *
 * Legacy was told the pass was off, so its own block says "disabled" -- which
 * would be a false record of a run where the pass ran here and succeeded.
 */
/**
 * The publishing rules, applied to a baseline article: no editor credit, one
 * source link, topic hashtags last.
 *
 * Deliberately narrow. The credit is a whole line with a known prefix per
 * language, the hashtag line is one this gateway can render again, and links
 * and the source block are structural. The disclaimer sentence legacy's prompt
 * produces ("Важливо: це матеріал…") sits inside the prose, and cutting
 * sentences out of prose is a different and riskier kind of edit; the way to
 * be rid of that one is for the editorial pass to succeed, which is what the
 * retries are for.
 */
function stripPublishingFurniture(
  body: string,
  primarySourceUrl: string,
  languageCode: string,
  topicAssignments: readonly unknown[],
  tagging: ArticleTagging,
): string {
  if (typeof body !== "string" || !body) return body;
  const creditPattern =
    /\n\s*(?:Знайшов і підготував для вас:|Found and prepared for you by|Für Sie gefunden und aufbereitet von)[^\n]*/giu;
  // Nothing assigned means no line, and no reason to read the catalog at all.
  const hashtags = topicAssignments.length
    ? renderTopicHashtags(topicAssignments, tagging, { languageCode })
    : "";
  let prose = body.replace(creditPattern, "").trimEnd();
  // Taken off here and put back below: legacy writes the line after the source
  // block when there is one and straight after the prose when there is not.
  if (hashtags && prose.endsWith(`\n\n${hashtags}`)) {
    prose = prose.slice(0, -hashtags.length).trimEnd();
  }
  // With no link to publish instead, the ones already there stay.
  const published = primarySourceUrl
    ? withSourceBlock(linklessProse(prose), primarySourceUrl, languageCode)
    : prose;
  return hashtags ? `${published}\n\n${hashtags}` : published;
}

function withEnrichmentNotes(
  notes: string | null | undefined,
  pass: EditorialPassResult,
): string | null {
  if (!notes) return notes ?? null;
  // Nothing to say when the pass never ran. Writing a block for a disabled
  // feature would put our record over legacy's for a decision legacy made,
  // and would invent an editorial_enrichment key on notes that had none.
  if (pass.summary.status === "disabled") return notes;
  try {
    const parsed = JSON.parse(notes) as Record<string, unknown>;
    parsed.editorial_enrichment = pass.summary;
    return JSON.stringify(parsed);
  } catch {
    // Unparseable notes are legacy's to own; replacing them with our own
    // shape would lose whatever they did contain.
    return notes;
  }
}

export class LegacyEditorialDraftGateway implements EditorialDraftGateway {
  private readonly generateDraft: GenerateDraftFunction;

  constructor(
    private readonly dependencies: LegacyEditorialDraftGatewayDependencies,
    generateDraftFn: GenerateDraftFunction = legacyGenerateDraft as GenerateDraftFunction,
  ) {
    this.generateDraft = generateDraftFn;
  }

  private get log(): Pick<Console, "info"> {
    return this.dependencies.log ?? console;
  }

  /** Diagnostics are never a reason for a draft to fail. */
  private logEvent(event: Record<string, unknown>): void {
    try {
      this.log.info?.(JSON.stringify(event));
    } catch {
      // A logger that throws loses one line; the article is unaffected.
    }
  }

  /**
   * The editorial pass and the composition of its result into a publishable
   * body: editor credit and topic hashtags, then Telegram's own message
   * validation -- the same finishing legacy applies to the baseline, applied
   * once and only to the version that ships.
   *
   * Returns the baseline untouched whenever the pass is off, unavailable, or
   * did not produce something publishable. Adding detail must never be a way
   * for an article to stop existing.
   */
  private async runEditorialPass(request: {
    state: "off" | "collect" | "enabled";
    article: { title?: string | null; canonical_url?: string | null };
    baseline: EnrichedArticle;
    evidence: readonly EditorialEvidence[];
    languageCode: string;
    editor: unknown;
    tagging: { state: string } & Record<string, unknown>;
    /**
     * The topics legacy assigned to this article.
     *
     * Threading these through is not optional decoration. The first version
     * passed an empty list, so an enriched article carried no hashtags however
     * the feature was configured -- the tags were assigned, stored, and then
     * dropped on the one path that ships. Turning the feature on appeared to
     * do nothing, which is the worst kind of broken: a setting that saves.
     */
    topicAssignments: readonly unknown[];
    unverified: boolean;
  }): Promise<EditorialPassResult> {
    const baselineOnly = (
      status: string,
      diagnostic: string | null = null,
    ): EditorialPassResult => ({
      draft: null,
      body: null,
      summary: {
        state: request.state,
        status,
        selected_version: "baseline",
        diagnostic,
        evidence_map: [],
        implementation: "typed-editorial-pass-v1",
      },
    });

    if (request.state === "off") return baselineOnly("disabled");
    if (!this.dependencies.enrichment) {
      return baselineOnly("fallback_to_baseline", "pass_not_configured");
    }
    // An unverified story keeps legacy's baseline, prefix and caveat intact.
    // Reproducing the UNVERIFIED TREND headline handling here would duplicate
    // a rule that exists to keep a rumour marked, and duplicated safety rules
    // drift. The pass is an improvement; skipping it costs nothing.
    if (request.unverified) {
      return baselineOnly("fallback_to_baseline", "unverified_story");
    }

    const outcome = await this.dependencies.enrichment.enrich({
      article: request.article,
      // The first evidence item is the article this run went to; corroborating
      // sources are appended after it.
      primarySourceUrl: request.evidence[0]?.url ?? "",
      baselineDraft: request.baseline,
      evidence: request.evidence,
      languageCode: request.languageCode,
      generator: this.dependencies.aiProvider as never,
    });

    if (outcome.status !== "completed") {
      return baselineOnly("fallback_to_baseline", outcome.diagnostic);
    }

    let body: string;
    try {
      // No editor credit.
      //
      // "Знайшов і підготував для вас: <name>" was appended to every article,
      // which is exactly why it stopped carrying information: a line that is
      // identical on every post is furniture. Removed at the owner's request.
      // The baseline path keeps its own credit; legacy appends that one.
      body = appendTopicHashtags(
        outcome.draft.telegramText,
        request.topicAssignments,
        request.tagging,
        { languageCode: request.languageCode },
      );
      validateMessage(body);
    } catch (error) {
      return baselineOnly(
        "fallback_to_baseline",
        `unpublishable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return {
      draft: outcome.draft,
      body,
      summary: {
        state: request.state,
        status: "completed",
        selected_version: "enriched",
        diagnostic: null,
        reader_angle: outcome.readerAngle,
        evidence_map: outcome.evidenceMap,
        similarity: outcome.similarity,
        attempts: outcome.attempts,
        provider: outcome.provider,
        model: outcome.model,
        implementation: "typed-editorial-pass-v1",
      },
    };
  }

  async generate(
    input: GenerateReviewDraftInput,
    signal?: AbortSignal,
  ): Promise<EditorialDraftGenerationResult> {
    const effectiveNewsSettings = buildEffectiveNewsSettings(
      input.settingsSnapshot,
      input.channelId,
      input.languageCode,
    );
    const featureFlags = await resolveFeatureFlags(
      effectiveNewsSettings.channelId,
      input.featureFlags,
      this.dependencies.repository,
    );
    const articleTagging = await resolveArticleTagging(
      effectiveNewsSettings,
      this.dependencies.repository,
      featureFlags,
    );
    const editorialEnrichment = resolveEditorialEnrichment(
      featureFlags,
      effectiveNewsSettings,
    );

    const usageEvents: RecordAiUsageInput[] = [];
    const generationRepository = buildGenerationRepositoryFacade(
      this.dependencies.repository,
      usageEvents,
    );

    // Corroborate before drafting, because src/draft.js derives the unverified
    // caveat from the EVIDENCE (draft.js:296), not from the prose. By the time
    // the draft is being written the decision has already been taken, so this
    // is the only point at which it can be affected without editing frozen
    // legacy code.
    //
    // Every failure here falls back to the original evidence. Adding detail
    // must never become a way for an article to stop being produced.
    let corroboratedEvidence = input.evidence;
    let corroborationAddedSources = false;
    const corroborationSummary: CorroborationSummary = {
      fact_plan: "not_configured",
      fact_plan_error: null,
      requests: 0,
      search_port: null,
      status: "not_run",
      error: null,
      searches: 0,
      failed_searches: 0,
      search_errors: [],
      publishers: 0,
      strong_publishers: [],
      evidence_added: false,
    };
    if (this.dependencies.factPlan && this.dependencies.corroboration) {
      try {
        const plan = await planFacts(this.dependencies.factPlan, {
          article: input.article as { title?: string; summary?: string | null },
          // No `as never` on the evidence, in either call.
          //
          // Those casts are how `evidenceText` survived review: they silenced
          // the one check that would have said corroboration was producing a
          // shape the editorial pipeline does not consume. A cast at a seam is
          // a decision to stop checking the seam.
          evidence: input.evidence,
          languageCode: input.languageCode,
          generator: this.dependencies.aiProvider as never,
        });
        corroborationSummary.fact_plan = plan.outcome;
        corroborationSummary.fact_plan_error = plan.errorCode;
        corroborationSummary.requests = plan.requests.length;
        if (plan.requests.length) {
          corroborationSummary.search_port = this.dependencies.factSearch
            ? "exa"
            : "provider_cascade";
          const outcome = await this.dependencies.corroboration.corroborate({
            evidence: input.evidence,
            requests: plan.requests,
            languageCode: input.languageCode,
            search:
              this.dependencies.factSearch
              ?? factSearchCorroborationPort(this.dependencies.aiProvider as never),
          });
          // Always take the outcome's evidence now.
          //
          // The service no longer clears `unverified_community` unless the
          // threshold was met, so this can no longer strip a caveat that was
          // not earned -- the reason this was restricted to `corroborated`
          // before. What it does take, on every article, are the extra sources
          // the searches found, which is the point of searching every article
          // rather than only the doubtful ones.
          // Paid searches, accounted for. Without this the ledger shows
          // nothing for a corroboration round, which is the state content
          // retrieval was in when "did Exa run?" could not be answered.
          usageEvents.push(...(outcome.usageEvents as RecordAiUsageInput[]));
          corroborationSummary.status = outcome.status;
          corroborationSummary.searches = outcome.searches;
          corroborationSummary.failed_searches = outcome.failedSearches ?? 0;
          corroborationSummary.search_errors = [...(outcome.searchErrors ?? [])];
          if (outcome.status !== "not_needed") {
            // Evidence first: the summary below is bookkeeping, and bookkeeping
            // must never be the reason corroborated evidence is lost.
            corroborationAddedSources =
              outcome.evidence.length > input.evidence.length;
            corroboratedEvidence = [...outcome.evidence];
            corroborationSummary.publishers = outcome.publishers?.length ?? 0;
            corroborationSummary.strong_publishers = [...(outcome.strongPublishers ?? [])];
          }
          corroborationSummary.evidence_added = corroborationAddedSources;
        }
      } catch (error) {
        corroboratedEvidence = input.evidence;
        corroborationAddedSources = false;
        // A planner that throws instead of returning an outcome never got to
        // say so; without this the line would read "not_configured" for a
        // gateway that plainly is configured.
        if (corroborationSummary.fact_plan === "not_configured") {
          corroborationSummary.fact_plan = "failed";
          corroborationSummary.fact_plan_error = errorCodeOf(error);
        }
        corroborationSummary.status = "error";
        corroborationSummary.error = errorCodeOf(error);
        corroborationSummary.evidence_added = false;
      }
    }
    // Written BEFORE drafting, on purpose: a run that then dies in the draft
    // (`draft_validation_failed`) is exactly the run someone will need to
    // explain, and a line written afterwards would never appear for it.
    this.logEvent({
      event: "evidence_corroboration",
      article_id: articleIdOf(input.article),
      ...corroborationSummary,
    });

    const generated = await this.generateDraft(
      {
        aiProvider: this.dependencies.aiProvider,
        client: this.dependencies.client,
        model: this.dependencies.model,
        repository: generationRepository,
        article: input.article,
        evidence: corroboratedEvidence,
        // Opted in HERE, and only when this gateway actually added sources.
        //
        // draft.js:293 refuses a draft when `!allowUnverified && hasNonPrimary`,
        // and every corroborating source arrives as `web_source`. Without this
        // a primary-source article that we deliberately corroborated becomes
        // undraftable -- the run fails with "Draft generation requires
        // primary-source evidence", which is exactly what happened in
        // integration and what the end-to-end check now reproduces.
        //
        // The caveat does NOT come back. draft.js only sets `unverified` for
        // `unverified_community`, and a primary article gaining web sources
        // computes to `web_source`. What changes is the system prompt it picks,
        // which is the honest outcome: the story now rests on more than one
        // kind of source.
        allowUnverified: corroborationAddedSources || input.allowUnverified,
        lease: input.lease,
        languageCode: input.languageCode,
        newsSettings: effectiveNewsSettings,
        editor: this.dependencies.editor,
        articleTagging,
        // Legacy's own editorial pass is switched off here, always.
        //
        // Not because it is bad, but because its structure validation demands
        // the model reproduce source text verbatim (editorial-enrichment.js:237
        // and :249) and `draft.js` swallows the throw, so a straight quote
        // where the source had a typographic one discarded the entire pass as
        // `enrichment_failed`. The owner's decision is that the model should
        // write its own article from the retrieved details rather than copy
        // them, so the pass moved here, where that requirement is gone and
        // grounding is still enforced by the same validator.
        editorialEnrichment: { state: "off" as const },
      },
      signal,
    );

    // The editorial pass, ours, on the baseline legacy just produced.
    //
    // It runs HERE and not inside `generateDraft` because the repository facade
    // above intercepts `createReviewDraft` and persists nothing -- legacy
    // composes the draft, this gateway is what returns it to be saved. So the
    // final article can still be changed at this point, which is what makes a
    // typed editorial pass possible without porting draft.js.
    const enrichment = await this.runEditorialPass({
      state: editorialEnrichment.state,
      article: input.article as { title?: string | null; canonical_url?: string | null },
      baseline: generated.baselineDraft as EnrichedArticle,
      evidence: corroboratedEvidence,
      languageCode: input.languageCode,
      editor: this.dependencies.editor,
      tagging: articleTagging,
      topicAssignments: generated.saved.topic_assignments ?? [],
      // The CORROBORATED evidence decides, not the original.
      //
      // Corroboration exists to earn the right to drop the unverified label:
      // when two strong publishers confirm a story, the service clears it. This
      // read `input.evidence`, so a story Exa had just verified still fell back
      // to the baseline as `unverified_story` -- the searches were paid for and
      // then ignored. An uncorroborated story keeps its original status in the
      // outcome's evidence and still falls back, as designed.
      unverified: isUnverified(corroboratedEvidence),
    });

    this.logEvent({
      event: "editorial_pass",
      article_id: generated.saved.article_id ?? articleIdOf(input.article),
      state: enrichment.summary.state ?? null,
      status: enrichment.summary.status ?? null,
      selected_version: enrichment.summary.selected_version ?? null,
      diagnostic: diagnosticCode(enrichment.summary.diagnostic),
      corroboration_status: corroborationSummary.status,
    });

    const output = {
      baselineDraft: generated.baselineDraft,
      enrichedDraft: enrichment.draft ?? null,
      editorialEnrichment: enrichment.summary,
      selectedModel: generated.model,
      selectedProvider: generated.provider,
    };

    return {
      draft: {
        article_id: generated.saved.article_id,
        // The baseline gets the publishing rules applied too.
        //
        // When the editorial pass falls back, the reader gets legacy's
        // article -- and legacy's article carries the editor credit and lists
        // every cited URL, which are the two things the owner asked to remove.
        // A run that failed for an internal reason then looks like the whole
        // change was reverted, and that is exactly how it was reported.
        //
        // The pass's own structure cannot be recovered without the model. The
        // furniture can, and it is line-level rather than prose surgery.
        body: enrichment.body ?? stripPublishingFurniture(
          generated.saved.body,
          input.evidence[0]?.url ?? "",
          input.languageCode,
          generated.saved.topic_assignments ?? [],
          articleTagging,
        ),
        model: generated.saved.model,
        prompt_version: enrichment.draft
          ? `${generated.saved.prompt_version}+typed-editorial-pass-v1`
          : generated.saved.prompt_version,
        // Only when corroboration is wired. Without a planner this gateway
        // promises to behave exactly as it did before corroboration existed,
        // and that includes the notes it returns; the log line alone says it
        // was not configured.
        reviewer_notes:
          !(this.dependencies.factPlan && this.dependencies.corroboration)
            ? withEnrichmentNotes(generated.saved.reviewer_notes, enrichment)
            : withCorroborationNotes(
                withEnrichmentNotes(generated.saved.reviewer_notes, enrichment),
                corroborationSummary,
              ),
        lease_name: generated.saved.lease_name ?? input.lease?.name ?? null,
        lease_owner_id: generated.saved.lease_owner_id ?? input.lease?.ownerId ?? null,
        // Omitted, not null, when tagging is off -- exactly what src/draft.js
        // does (`...(state !== "off" ? { topic_assignments } : {})`).
        //
        // This gateway translated that omission into an explicit null, and null
        // is not undefined: the repository's `withTopics` test admitted it,
        // stringified it to the JSON literal `null`, and
        // create_review_draft_with_topics refused it. Every review draft failed
        // whenever tagging was off, which is the default, while legacy running
        // the same repository was fine.
        //
        // The repositories never differed. This call site did.
        ...(generated.saved.topic_assignments != null
          ? { topic_assignments: generated.saved.topic_assignments }
          : articleTagging.state === "off"
            ? {}
            : { topic_assignments: [] }),
        topic_assignment_source:
          generated.saved.topic_assignment_source ?? null,
        topic_assigned_model:
          generated.saved.topic_assigned_model ??
          (articleTagging.state === "off" ? null : generated.model),
      },
      usageEvents,
      output: output as EditorialDraftGenerationResult["output"],
    };
  }
}
