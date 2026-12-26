import assert from "node:assert/strict";
import test from "node:test";

import { classifyNewsJobExecutionError } from "../../src/telegram/telegram-news-job-worker.js";
import { TypedNewsJobWorkflowAdapter } from "../../src/telegram/typed-news-job-workflow.adapter.js";
import { TypedNewsJobDeliveryAdapter } from "../../src/telegram/typed-news-job-delivery.adapter.js";
import type {
  TelegramNewsCheckpointRow,
  TelegramNewsJobClaimRow,
  SaveTelegramNewsJobCheckpointInput,
} from "../../src/telegram/telegram-persistence.contracts.js";

/**
 * The `/news` research and delivery phases for the typed runtime.
 *
 * These two adapters are the reason `/news` did anything at all on the typed
 * runtime, and every assertion here is aimed at a way it could quietly do the
 * wrong thing rather than fail loudly: research a second time and be billed
 * twice, publish a draft that was never approved, generate under an automatic
 * policy that publishes before the checkpoint exists, hold the pipeline lease
 * after a failure, or answer the operator with the wrong sentence.
 */

const SETTINGS = {
  channelId: "@integration",
  reviewChatId: 4242,
  approvalPolicy: "manual",
  languageCode: "en",
  topicCodes: ["technology"],
  customTopics: [],
  excludedTopicCodes: [],
  version: 7,
};

function job(overrides: Partial<TelegramNewsJobClaimRow> = {}): TelegramNewsJobClaimRow {
  return {
    id: "job-1",
    request_update_id: 900_001,
    telegram_channel_id: "@integration",
    control_chat_id: 4242,
    requested_by: 77,
    settings_snapshot: SETTINGS as never,
    claim_phase: "execute",
    claim_token: "claim-1",
    outcome_status: null,
    draft_id: null,
    publication_message_id: null,
    error_code: null,
    execution_attempt_count: 0,
    delivery_attempt_count: 0,
    ...overrides,
  };
}

function checkpointRow(
  overrides: Partial<TelegramNewsCheckpointRow> = {},
): TelegramNewsCheckpointRow {
  return {
    update_id: 900_001,
    status: "review_ready",
    draft_id: "draft-1",
    preview: "Preview body",
    window_hours: 48,
    created_at: "2026-09-03T10:00:00.000Z",
    updated_at: "2026-09-03T10:00:00.000Z",
    publication_message_id: null,
    settings_snapshot: SETTINGS as never,
    ...overrides,
  };
}

class NoResearchCandidatesError extends Error {
  override readonly name = "NoResearchCandidatesError";
}

function selection(id = "article-1") {
  return {
    article: { id },
    source: { name: "Example", is_primary: true },
    canonicalUrl: "https://example.test/a",
    title: "A title",
    publishedAt: "2026-09-03T09:00:00.000Z",
    evidenceText: "Evidence.",
  };
}

/** Records every call, so ordering and non-calls are both assertable. */
function harness(
  options: {
    checkpoints?: TelegramNewsCheckpointRow | null;
    researchResults?: Array<"empty" | ReturnType<typeof selection> | Error>;
    acquire?: boolean;
    renew?: boolean;
    draftStatus?: string;
    publishResult?: unknown;
    settings?: Record<string, unknown>;
    /** The first checkpoint status whose save finds the claim gone. */
    claimLostAt?: string;
    /** Articles whose drafts the rules refuse. */
    refusedIds?: string[];
    /** Runs while an article is drafted. */
    whileDrafting?: () => Promise<void>;
  } = {},
) {
  const calls: string[] = [];
  const saved: SaveTelegramNewsJobCheckpointInput[] = [];
  const generateInputs: Record<string, unknown>[] = [];
  let stored = options.checkpoints ?? null;
  const results = [...(options.researchResults ?? [selection()])];
  const timers: Array<() => void> = [];
  let approved = false;

  const adapter = new TypedNewsJobWorkflowAdapter({
    research: {
      async execute(request) {
        calls.push(`research:${(request.input as { windowHours?: number }).windowHours}`);
        const next = results.shift();
        if (next === undefined || next === "empty") {
          throw new NoResearchCandidatesError("no candidates");
        }
        if (next instanceof Error) throw next;
        return { selected: next as never };
      },
      async setAsideArticle(article) {
        calls.push(`setAside:${article.id}`);
      },
    },
    editorial: {
      async generateReviewDraft(input: Record<string, unknown>) {
        calls.push("generate");
        generateInputs.push(input);
        await options.whileDrafting?.();
        if (options.refusedIds?.includes((input.article as { id: string }).id)) {
          throw Object.assign(new Error("refused"), {
            code: "draft_validation_failed", cause: { code: "too_many_sentences", measured: 7 },
          });
        }
        return {
          draft: { id: "draft-1" },
          generation: { draft: { body: "Preview body" } },
        };
      },
      async publishApprovedDraft() {
        calls.push("publish");
        // Mirrors `claim_draft_for_publication_with_policy`, which accepts only
        // an `approved` draft. Without this the fake would publish anything,
        // and a workflow that skipped the approve would still pass.
        if (!approved && (options.draftStatus ?? "review") === "review") {
          throw new Error("Draft is not publishable: not_approved");
        }
        return (
          options.publishResult ?? {
            status: "published",
            alreadyPublished: false,
            publication: { telegram_message_id: 555 },
          }
        );
      },
      async reconcilePublication() {
        throw new Error("unused");
      },
    } as never,
    editorialPersistence: {
      async getDraft() {
        calls.push("getDraft");
        return { id: "draft-1", status: options.draftStatus ?? "review" };
      },
      async approveDraft() {
        calls.push("approveDraft");
        approved = true;
        return { id: "draft-1", status: "approved" };
      },
    } as never,
    checkpoints: {
      async getTelegramNewsCheckpoint() {
        calls.push("getCheckpoint");
        return stored;
      },
      async saveTelegramNewsCheckpoint(): Promise<never> {
        throw new Error("the workflow must save under its claim");
      },
      async saveTelegramNewsJobCheckpoint(input: SaveTelegramNewsJobCheckpointInput) {
        calls.push(`saveCheckpoint:${input.status}`);
        if (options.claimLostAt === input.status) return null;
        saved.push(input);
        stored = checkpointRow({
          status: input.status,
          draft_id: input.draftId,
          preview: input.preview,
          window_hours: input.windowHours,
          publication_message_id: input.publicationMessageId,
        });
        return stored;
      },
    },
    pipelineLease: {
      async acquire() {
        calls.push("acquire");
        return options.acquire ?? true;
      },
      async renew() {
        calls.push("renew");
        return options.renew ?? true;
      },
      async release() {
        calls.push("release");
        return true;
      },
    },
    ownerId: "owner-1",
    // Deterministic: the heartbeat never fires on its own, and a test that
    // wants a renewal drives it explicitly.
    setIntervalImpl: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearIntervalImpl: () => undefined,
  });

  return { adapter, calls, saved, generateInputs, fireHeartbeat: () => timers.forEach((t) => t()) };
}

test("an existing checkpoint is reported without researching again", async () => {
  const { adapter, calls } = harness({ checkpoints: checkpointRow() });

  const outcome = await adapter.run(job(), {});

  assert.deepEqual(outcome, {
    status: "review_ready",
    draftId: "draft-1",
    publicationMessageId: null,
  });
  // The whole point: the research was already done and paid for. A retry of
  // this job must not spend it again, so nothing may reach the provider.
  assert.deepEqual(calls, ["getCheckpoint"]);
});

test("a fresh job researches under the pipeline lease and checkpoints review_ready", async () => {
  const { adapter, calls, saved } = harness();

  const outcome = await adapter.run(job(), {});

  assert.equal(outcome.status, "review_ready");
  assert.equal(outcome.draftId, "draft-1");
  assert.deepEqual(calls, [
    "getCheckpoint",
    "acquire",
    "research:48",
    "generate",
    "release",
    "saveCheckpoint:review_ready",
  ]);
  // The lease is released before the checkpoint write, and both happen: a run
  // that kept the lease would block the scheduler for its full 15-minute TTL.
  assert.equal(saved[0]?.preview, "Preview body");
  assert.equal(saved[0]?.windowHours, 48);
});

test("an empty first tier escalates to the wider window rather than giving up", async () => {
  const { adapter, calls } = harness({ researchResults: ["empty", selection()] });

  const outcome = await adapter.run(job(), {});

  assert.equal(outcome.status, "review_ready");
  assert.deepEqual(
    calls.filter((call) => call.startsWith("research")),
    ["research:48", "research:168"],
  );
});

test("a non-empty research failure surfaces immediately instead of escalating", async () => {
  const boom = new Error("provider exhausted");
  const { adapter, calls } = harness({ researchResults: [boom, selection()] });

  await assert.rejects(adapter.run(job(), {}), /provider exhausted/);
  // Escalating here would re-run a failing provider against a wider window,
  // spending more on the same failure.
  assert.deepEqual(
    calls.filter((call) => call.startsWith("research")),
    ["research:48"],
  );
  assert.ok(calls.includes("release"), "the lease must be released on failure");
});

test("an AI outage that empties the tiers is thrown for a retry, not checkpointed", async () => {
  const unjudged = Object.assign(new NoResearchCandidatesError("no answer"), {
    code: "story_deduplication_unavailable",
  });
  const { adapter, calls } = harness({ researchResults: [unjudged, "empty"] });

  await assert.rejects(adapter.run(job(), {}), { code: "story_deduplication_unavailable" });
  assert.deepEqual(calls, ["getCheckpoint", "acquire", "research:48", "research:168", "release"]);
});

test("every tier empty checkpoints no_candidates rather than throwing", async () => {
  const { adapter, calls } = harness({ researchResults: ["empty", "empty"] });

  const outcome = await adapter.run(job(), {});

  assert.deepEqual(outcome, {
    status: "no_candidates",
    draftId: null,
    publicationMessageId: null,
  });
  // Checkpointed, not merely returned: the delivery phase reads the
  // checkpoint, so an uncheckpointed outcome is undeliverable.
  assert.ok(calls.includes("saveCheckpoint:no_candidates"));
  assert.ok(calls.includes("release"));
});

test("a busy pipeline raises the message the worker classifies as a retryable busy", async () => {
  const { adapter, calls } = harness({ acquire: false });

  await assert.rejects(adapter.run(job(), {}), /already running/);
  // Wording is load-bearing: `defaultExecutionError` matches /already running/i
  // to choose a non-terminal retry. A reworded message becomes a terminal
  // failure and the operator's /news dies instead of waiting its turn.
  assert.deepEqual(calls, ["getCheckpoint", "acquire"]);
});

test("a lost lease stops the run before generation tokens are spent", async () => {
  const { adapter, calls, fireHeartbeat } = harness({
    renew: false,
    researchResults: [selection()],
  });

  const original = adapter as unknown as {
    options: { research: { execute: (...args: unknown[]) => Promise<unknown> } };
  };
  const inner = original.options.research.execute.bind(original.options.research);
  original.options.research.execute = async (...args: unknown[]) => {
    const result = await inner(...args);
    // The lease expires while research is running, which is the realistic
    // failure: research is the long phase.
    fireHeartbeat();
    await Promise.resolve();
    return result;
  };

  await assert.rejects(adapter.run(job(), {}), /ownership was lost/);
  assert.ok(!calls.includes("generate"), "generation must not run without the lease");
  assert.ok(calls.includes("release"));
});

test("an automatic channel generates a manual draft, then approves and publishes it", async () => {
  const { adapter, calls, saved, generateInputs } = harness({
    settings: { approvalPolicy: "automatic" },
  });
  const automatic = job({
    settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never,
  });

  const outcome = await adapter.run(automatic, {});

  assert.deepEqual(outcome, {
    status: "published",
    draftId: "draft-1",
    publicationMessageId: 555,
  });
  // Generation must not itself auto-publish: publishing before the
  // review_ready checkpoint exists would leave a published article that no
  // checkpoint records, so a crash in between loses the connection to /news.
  assert.equal(generateInputs[0]?.settingsSnapshot &&
    (generateInputs[0].settingsSnapshot as { approvalPolicy?: string }).approvalPolicy,
    "manual");
  assert.deepEqual(saved.map((entry) => entry.status), ["review_ready", "published"]);
  // `claim_draft_for_publication_with_policy` accepts only `approved`, so the
  // approve is a precondition, not a formality. Asserted as a subsequence
  // rather than with indexOf: a missing call gives indexOf -1, which is less
  // than every index, so the obvious form of this assertion cannot fail.
  assert.deepEqual(
    calls.filter((call) => ["getDraft", "approveDraft", "publish"].includes(call)),
    ["getDraft", "approveDraft", "publish"],
  );
});

test("a worker that lost its claim stops at the checkpoint and publishes nothing", async () => {
  const { adapter, calls } = harness({ claimLostAt: "review_ready" });

  await assert.rejects(
    adapter.run(
      job({ settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never }),
      {},
    ),
    /claim was lost before its checkpoint/,
  );
  assert.ok(!calls.includes("approveDraft"));
  assert.ok(!calls.includes("publish"));
});

test("a claim lost during publication fails the run and leaves review_ready to resume", async () => {
  const { adapter, saved } = harness({ claimLostAt: "published" });

  await assert.rejects(
    adapter.run(
      job({ settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never }),
      {},
    ),
    /claim was lost before its checkpoint/,
  );
  assert.deepEqual(saved.map((entry) => entry.status), ["review_ready"]);
});

test("the successor records a post its predecessor already published", async () => {
  const { adapter, calls, saved } = harness({
    draftStatus: "published",
    publishResult: {
      status: "already_published",
      alreadyPublished: true,
      publication: { telegram_message_id: 777 },
    },
    checkpoints: checkpointRow({
      settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never,
    }),
  });

  const outcome = await adapter.run(
    job({ settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never }),
    {},
  );

  assert.deepEqual(outcome, {
    status: "published",
    draftId: "draft-1",
    publicationMessageId: 777,
  });
  assert.equal(saved.at(-1)?.publicationMessageId, 777);
  assert.ok(!calls.includes("approveDraft"));
});

test("an automatic run resumes from a review_ready checkpoint by publishing, not researching", async () => {
  const { adapter, calls } = harness({
    checkpoints: checkpointRow({
      settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never,
    }),
  });

  const outcome = await adapter.run(
    job({ settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never }),
    {},
  );

  assert.equal(outcome.status, "published");
  assert.ok(!calls.some((call) => call.startsWith("research")));
  assert.ok(!calls.includes("acquire"), "resuming a publish needs no pipeline lease");
});

test("a rejected draft is refused rather than published", async () => {
  const { adapter } = harness({
    draftStatus: "rejected",
    checkpoints: checkpointRow({
      settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never,
    }),
  });

  // Narrower than the scheduler's equivalent, which tolerates `rejected`.
  // Legacy's /news path does not, and publishing a draft a human rejected is
  // the worst outcome this path can produce.
  await assert.rejects(
    adapter.run(
      job({ settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never }),
      {},
    ),
    /is not publishable/,
  );
});

test("a draft left in publishing is reported as unresolved, not published again", async () => {
  const { adapter, calls } = harness({
    draftStatus: "publishing",
    checkpoints: checkpointRow({
      settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never,
    }),
  });

  await assert.rejects(
    adapter.run(
      job({ settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never }),
      {},
    ),
    (error) => {
      assert.deepEqual(classifyNewsJobExecutionError(error), {
        errorCode: "publication_unresolved",
        terminal: true,
      });
      return true;
    },
  );
  assert.ok(!calls.includes("publish"), "publishing would pay for the topic check again");
});

test("a policy block is checkpointed as blocked_by_policy, not as published", async () => {
  const { adapter, saved } = harness({
    publishResult: { status: "blocked", reasonCode: "excluded_topic", publication: null },
    checkpoints: checkpointRow({
      settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never,
    }),
  });

  const outcome = await adapter.run(
    job({ settings_snapshot: { ...SETTINGS, approvalPolicy: "automatic" } as never }),
    {},
  );

  assert.equal(outcome.status, "blocked_by_policy");
  assert.equal(outcome.publicationMessageId, null);
  assert.equal(saved.at(-1)?.status, "blocked_by_policy");
});

// --- delivery ---------------------------------------------------------------

function deliveryHarness(
  options: {
    checkpoint?: TelegramNewsCheckpointRow | null;
    reviewStatus?: string;
    draftStatus?: string;
    notifyFails?: boolean;
  } = {},
) {
  const sent: string[] = [];
  const reviews: Record<string, unknown>[] = [];
  const adapter = new TypedNewsJobDeliveryAdapter({
    drafts: {
      async getDraft(id) {
        assert.equal(id, "draft-1");
        return { status: options.draftStatus ?? "publishing" };
      },
    },
    checkpoints: {
      async getTelegramNewsCheckpoint() {
        return options.checkpoint === undefined ? checkpointRow() : options.checkpoint;
      },
      async saveTelegramNewsCheckpoint() {
        throw new Error("delivery must not write checkpoints");
      },
      async saveTelegramNewsJobCheckpoint() {
        throw new Error("delivery must not write checkpoints");
      },
    },
    reviewDelivery: {
      async execute(input) {
        reviews.push(input as never);
        return { status: options.reviewStatus ?? "review_ready" };
      },
    },
    adminMessages: {
      async notify(input) {
        if (options.notifyFails) throw new Error("telegram unavailable");
        sent.push(input.text);
      },
    },
  });
  return { adapter, sent, reviews };
}

test("a review-ready job delivers the checkpoint's preview, not the job row's", async () => {
  const { adapter, reviews } = deliveryHarness();

  await adapter.deliver(job({ outcome_status: "review_ready", draft_id: "draft-1" }), {});

  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]?.preview, "Preview body");
  assert.equal(reviews[0]?.draftId, "draft-1");
  assert.equal(reviews[0]?.chatId, 4242);
});

test("a checkpoint that does not match the job is refused rather than delivered", async () => {
  for (const checkpoint of [
    null,
    checkpointRow({ status: "no_candidates" }),
    checkpointRow({ draft_id: "other-draft" }),
    checkpointRow({ preview: "" }),
    // The case legacy's `!==` missed: two nulls compare equal, so a
    // review_ready checkpoint with no draft would have been delivered as a
    // review card with live Publish and Reject buttons and nothing behind them.
    checkpointRow({ draft_id: null }),
  ]) {
    const { adapter, reviews } = deliveryHarness({ checkpoint });
    await assert.rejects(
      adapter.deliver(job({ outcome_status: "review_ready", draft_id: null }), {}),
      /review checkpoint is invalid/,
    );
    assert.equal(reviews.length, 0);
  }
});

test("an already-resolved review tells the operator instead of failing silently", async () => {
  const { adapter, sent } = deliveryHarness({ reviewStatus: "review_unavailable" });

  await adapter.deliver(job({ outcome_status: "review_ready", draft_id: "draft-1" }), {});

  assert.deepEqual(sent, [
    "This draft's review was already completed or is no longer actionable.",
  ]);
});

test("each terminal outcome renders the operator sentence legacy sends", async () => {
  const cases: Array<[Partial<TelegramNewsJobClaimRow>, string]> = [
    [
      { outcome_status: "no_candidates" },
      "No suitable recent news was found. Nothing was drafted or published.",
    ],
    [
      { outcome_status: "published", publication_message_id: 99 },
      "Published automatically as Telegram message 99.",
    ],
    [{ outcome_status: "published" }, "Published automatically."],
    [
      { outcome_status: "blocked_by_policy" },
      "Publication was blocked by the current excluded-topic policy. Nothing was sent to the news channel.",
    ],
    [
      { outcome_status: "failed", error_code: "publication_unresolved" },
      "The news request stopped because publication status is unresolved. Reconcile the draft before starting /news again.",
    ],
    [
      { outcome_status: "failed", error_code: "news_job_failed" },
      "The news request could not be completed after its retry budget. Check draft and publication status before starting /news again.",
    ],
  ];

  for (const [overrides, expected] of cases) {
    const { adapter, sent } = deliveryHarness({ draftStatus: "approved" });
    await adapter.deliver(job(overrides), {});
    assert.deepEqual(sent, [expected]);
  }
});

test("a failed job whose draft is still publishing asks the owner to reconcile it", async () => {
  // What a process killed during the send on its last attempt leaves behind:
  // the SQL claim ends the job and knows nothing about the draft.
  const reconcile = /publication status is unresolved\. Reconcile the draft/;
  const general = /could not be completed after its retry budget/;
  const cases: Array<[Parameters<typeof deliveryHarness>[0], RegExp]> = [
    [{}, reconcile],
    [{ draftStatus: "approved" }, general],
    [{ draftStatus: "published" }, general],
    [{ checkpoint: null }, general],
    [{ checkpoint: checkpointRow({ status: "no_candidates", draft_id: null }) }, general],
  ];
  for (const [options, expected] of cases) {
    const { adapter, sent } = deliveryHarness(options);
    await adapter.deliver(
      job({ outcome_status: "failed", error_code: "stale_execution_claim" }),
      {},
    );
    assert.equal(sent.length, 1);
    assert.match(sent[0] ?? "", expected);
  }
});

test("an unreportable outcome fails rather than completing the job silently", async () => {
  const { adapter } = deliveryHarness();

  await assert.rejects(
    adapter.deliver(job({ outcome_status: "already_running" }), {}),
    /outcome is invalid/,
  );
});

test("a failed admin message propagates, so the delivery phase retries it", async () => {
  const { adapter } = deliveryHarness({ notifyFails: true });

  // Swallowing this would complete the job with the operator never told, and
  // the channel's next /news would be the only sign anything happened.
  await assert.rejects(
    adapter.deliver(job({ outcome_status: "no_candidates" }), {}),
    /telegram unavailable/,
  );
});

test("publication is keyed on the job row's channel, not the snapshot's copy of it", async () => {
  // The snapshot is a point-in-time copy taken at enqueue. The row is what the
  // atomic function recorded the request against, and it is what the
  // one-job-per-channel rule and the policy-block lookup are keyed on. A drift
  // between them must resolve to the row, or a job would publish to and be
  // policy-checked against a channel other than the one it belongs to.
  const publishInputs: Record<string, unknown>[] = [];
  const { adapter } = harness({
    checkpoints: checkpointRow({
      settings_snapshot: {
        ...SETTINGS,
        approvalPolicy: "automatic",
        channelId: "@stale-snapshot-channel",
      } as never,
    }),
    draftStatus: "approved",
  });
  const inner = adapter as unknown as {
    options: { editorial: { publishApprovedDraft: (input: unknown) => Promise<unknown> } };
  };
  const original = inner.options.editorial.publishApprovedDraft.bind(inner.options.editorial);
  inner.options.editorial.publishApprovedDraft = async (input: unknown) => {
    publishInputs.push(input as Record<string, unknown>);
    return original(input);
  };

  await adapter.run(
    job({
      telegram_channel_id: "@real-channel",
      settings_snapshot: {
        ...SETTINGS,
        approvalPolicy: "automatic",
        channelId: "@stale-snapshot-channel",
      } as never,
    }),
    {},
  );

  assert.equal(publishInputs[0]?.channelId, "@real-channel");
});

test("a second worker cannot start research while another run holds the lease", async () => {
  // The requirement stated plainly: never run a new research pass while one is
  // already running. Research is the expensive phase -- a duplicate does not
  // corrupt anything, because the atomic functions refuse a lost claim at the
  // end, but it is paid for in full before that refusal happens.
  //
  // The earlier test for this only proved the refusal path by forcing
  // acquire() to return false. This models the lease as it actually behaves:
  // one holder at a time, keyed on owner, released on completion.
  let holder: string | null = null;
  const makeLease = () => ({
    async acquire({ ownerId }: { ownerId: string }) {
      if (holder !== null && holder !== ownerId) return false;
      holder = ownerId;
      return true;
    },
    async renew({ ownerId }: { ownerId: string }) {
      return holder === ownerId;
    },
    async release({ ownerId }: { ownerId: string }) {
      if (holder === ownerId) holder = null;
      return true;
    },
  });

  let releaseFirst!: () => void;
  let started!: () => void;
  const firstResearchStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const first = harness();
  (first.adapter as unknown as { options: Record<string, unknown> }).options.pipelineLease =
    makeLease();
  const research = (first.adapter as unknown as {
    options: { research: { execute: (...args: unknown[]) => Promise<unknown> } };
  }).options.research;
  const inner = research.execute.bind(research);
  // Holds the first run inside its research phase, lease held, until released.
  // Arguments are forwarded: dropping them made the stub throw after the test
  // ended, which node reported as an unhandled rejection rather than a failure.
  research.execute = async (...args: unknown[]) => {
    started();
    await gate;
    return inner(...args);
  };
  const firstRun = first.adapter.run(job(), {});

  await firstResearchStarted;

  // A different worker -- a second container, or the same job reclaimed after
  // its worker's claim went stale -- takes the job and tries to research it.
  const second = harness();
  (second.adapter as unknown as { options: Record<string, unknown> }).options.pipelineLease =
    makeLease();
  (second.adapter as unknown as { options: Record<string, unknown> }).options.ownerId =
    "second-owner";

  await assert.rejects(
    second.adapter.run(job(), {}),
    /already running/,
    "a second run must be refused while the first holds the lease",
  );
  assert.ok(
    !second.calls.some((call) => call.startsWith("research")),
    `the second run must not reach a provider, got: ${second.calls.join(", ")}`,
  );

  // Let the first run finish rather than leaving it suspended: an abandoned
  // promise surfaces as an unhandled rejection attributed to whichever test
  // happens to be running when it settles.
  releaseFirst();
  await firstRun;
  assert.equal(holder, null, "the first run must release the lease when it completes");
});

test("an unrecognised review-delivery status fails rather than completing silently", async () => {
  // The delivery port is structural and typed `{ status: string }`, so a status
  // the adapter does not know about cannot be caught by the compiler. Without a
  // runtime guard it fell through: the job completed, and the operator who
  // typed /news was told nothing.
  //
  // Retrying is the right outcome. The delivery phase has its own attempt
  // budget, and an unrenderable status is a bug to surface, not a result to
  // swallow.
  const { adapter, sent } = deliveryHarness({ reviewStatus: "queued_for_later" });

  await assert.rejects(
    adapter.deliver(job({ outcome_status: "review_ready", draft_id: "draft-1" }), {}),
    /unrecognized status: queued_for_later/,
  );
  assert.deepEqual(sent, [], "no operator message may be invented for a status we cannot render");
});

test("review_ready still completes without an operator message", async () => {
  // The control: the guard must not turn the ordinary success path into a
  // failure. A delivered review card IS the message; nothing further is sent.
  const { adapter, sent, reviews } = deliveryHarness({ reviewStatus: "review_ready" });
  await adapter.deliver(job({ outcome_status: "review_ready", draft_id: "draft-1" }), {});
  assert.equal(reviews.length, 1);
  assert.deepEqual(sent, []);
});

test("a refused draft costs the article, not the job: the next one is drafted under the same lease", async () => {
  const { adapter, calls } = harness({
    researchResults: [selection("a"), selection("b")],
    refusedIds: ["a"],
  });
  assert.equal((await adapter.run(job(), {})).status, "review_ready");
  assert.deepEqual(calls, [
    "getCheckpoint", "acquire", "research:48", "generate", "setAside:a",
    "research:48", "generate", "release", "saveCheckpoint:review_ready",
  ]);
});

test("a job whose every article was refused fails, and is not checkpointed as a day without news", async () => {
  const { adapter, saved, calls } = harness({ researchResults: [selection("a")], refusedIds: ["a"] });
  await assert.rejects(adapter.run(job(), {}), (error) => {
    // A retry would find the article gone and report no news.
    assert.deepEqual(classifyNewsJobExecutionError(error), { errorCode: "draft_validation_failed", terminal: true });
    return true;
  });
  assert.deepEqual(saved, []);
  assert.equal(calls.at(-1), "release");
});

test("an outage after a refused article is reported as the outage, which a retry can settle", async () => {
  const outage = Object.assign(new NoResearchCandidatesError("unchecked"), { code: "story_deduplication_unavailable" });
  const { adapter } = harness({ researchResults: [selection("a"), outage], refusedIds: ["a"] });
  await assert.rejects(adapter.run(job(), {}), (error) => {
    assert.deepEqual(classifyNewsJobExecutionError(error), {
      errorCode: "story_deduplication_unavailable", terminal: false,
    });
    return true;
  });
});

test("a job that lost its lease or was cancelled while drafting sets no article aside", async () => {
  const lost = harness({
    refusedIds: ["article-1"],
    renew: false,
    whileDrafting: async () => {
      lost.fireHeartbeat();
      await new Promise((resolve) => setImmediate(resolve));
    },
  });
  await assert.rejects(lost.adapter.run(job(), {}));
  assert.deepEqual(lost.calls.filter((call) => /setAside|research/.test(call)), ["research:48"]);

  const controller = new AbortController();
  const stopped = harness({ refusedIds: ["article-1"], whileDrafting: async () => controller.abort() });
  await assert.rejects(stopped.adapter.run(job(), { signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(stopped.calls.filter((call) => /setAside|research/.test(call)), ["research:48"]);
});

test("a refusal is reported when an outage came before it, in a window that a wider one made good", async () => {
  const outage = Object.assign(new NoResearchCandidatesError("unchecked"), { code: "story_deduplication_unavailable" });
  const { adapter, calls } = harness({ researchResults: [outage, selection("a"), "empty"], refusedIds: ["a"] });
  await assert.rejects(adapter.run(job(), {}), { code: "draft_validation_failed" });
  assert.deepEqual(calls.filter((call) => call.startsWith("research")), ["research:48", "research:168", "research:168"]);
});
