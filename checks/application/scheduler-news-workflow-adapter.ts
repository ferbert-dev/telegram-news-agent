import assert from "node:assert/strict";
import test from "node:test";

import {
  TypedSchedulerNewsWorkflowAdapter,
  buildDraftEvidence,
  type NewsWorkflowEditorialPort,
  type NewsWorkflowResearchPort,
  type ResearchSelection,
} from "../../src/scheduler/typed-scheduler-news-workflow.adapter.js";
import { buildDraftEvidence as legacyBuildDraftEvidence } from "../../src/pipeline.js";

import type {
  SchedulerNewsWorkflowApplicationPort,
  SchedulerSettingsSnapshot,
} from "../../src/scheduler/scheduler-application.contracts.js";

const settingsSnapshot: SchedulerSettingsSnapshot = {
  channelId: "@channel",
  reviewChatId: 4242,
  scheduleIntervalMinutes: 360,
  languageCode: "en",
  topicCodes: ["ai"],
  customTopics: [],
  excludedTopicCodes: [],
  excludedTopicsProvenance: { source: "news_bot_settings", settingsVersion: 7 },
  approvalPolicy: "manual",
  quietHoursEnabled: true,
  nextRunAt: null,
  version: 7,
  updatedBy: 99,
};

const lease = { name: "news-pipeline", ownerId: "owner-1" };

function selection(overrides: Partial<ResearchSelection> = {}): ResearchSelection {
  return {
    article: { id: "article-1" },
    source: { name: "Example", is_primary: true },
    canonicalUrl: "https://example.com/story",
    title: "A headline",
    publishedAt: "2026-06-26T18:00:00Z",
    evidenceText: "Extracted evidence.",
    ...overrides,
  };
}

function noCandidates(): Error {
  const error = new Error("No recent news candidates were found");
  error.name = "NoResearchCandidatesError";
  return error;
}

/** Research that also sets articles aside only where a test expects it. */
function newsWorkflow(
  research: Pick<NewsWorkflowResearchPort, "execute"> & Partial<NewsWorkflowResearchPort>,
  editorial: NewsWorkflowEditorialPort,
) {
  return new TypedSchedulerNewsWorkflowAdapter(
    { setAsideArticle: async () => assert.fail("no article was refused"), ...research },
    editorial,
  );
}

function editorialFake(record?: unknown[]) {
  return {
    async generateReviewDraft(input: unknown) {
      record?.push(input);
      return { draft: { id: "draft-1" }, generation: { draft: { body: "Preview body" } } };
    },
  };
}

// ---------------------------------------------------------------------------
// Evidence parity with the legacy bridge
// ---------------------------------------------------------------------------

test("buildDraftEvidence matches the legacy pipeline.js implementation exactly", () => {
  // This is the shape the draft generator grounds every claim against, so a
  // divergence here silently changes what the model is allowed to assert.
  const cases: ResearchSelection[] = [
    selection(),
    selection({ source: { name: "Web", is_primary: false } }),
    selection({ verificationStatus: "web_source" }),
    selection({ evidenceUrl: "https://example.com/final" }),
    // Reddit-sourced: unverified with a distinct discovery URL adds a second
    // evidence item; the same URL must not.
    selection({
      unverified: true,
      source: { name: "r/news", is_primary: false },
      discoveryUrl: "https://reddit.example/thread",
    }),
    selection({
      unverified: true,
      source: { name: "r/news", is_primary: false },
      discoveryUrl: "https://example.com/story",
    }),
    selection({ unverified: true, source: { name: "r/news", is_primary: false }, discoveryUrl: null }),
    // `publisher ?? source.name` -- the research engines set publisher on
    // web-search candidates, and without this case the fallback branch is
    // never exercised (mutating it to always use source.name kept every test
    // green before this was added).
    selection({ publisher: "Independent Wire" }),
    selection({ publisher: "Independent Wire", unverified: true, source: { name: "r/news", is_primary: false }, discoveryUrl: "https://reddit.example/t" }),
    // verificationStatus explicitly set alongside unverified: pins the `??`
    // short-circuit rather than the unverified branch.
    selection({ verificationStatus: "primary_source", unverified: true }),
    // discoveryUrl equal to an explicit evidenceUrl (not just canonicalUrl).
    selection({
      unverified: true,
      source: { name: "r/news", is_primary: false },
      evidenceUrl: "https://example.com/final",
      discoveryUrl: "https://example.com/final",
    }),
  ];

  for (const candidate of cases) {
    assert.deepEqual(
      buildDraftEvidence(candidate),
      legacyBuildDraftEvidence(candidate),
      JSON.stringify(candidate),
    );
  }
});

// ---------------------------------------------------------------------------
// Tier escalation
// ---------------------------------------------------------------------------

test("a first-tier selection returns review_ready with that tier's window and never escalates", async () => {
  const queries: number[] = [];
  const adapter = newsWorkflow(
    {
      async execute(request) {
        queries.push(request.input.windowHours!);
        return { selected: selection() };
      },
    },
    editorialFake(),
  );

  const result = await adapter.run({ settingsSnapshot, lease });

  assert.deepEqual(result, {
    status: "review_ready",
    draftId: "draft-1",
    preview: "Preview body",
    windowHours: 48,
  });
  assert.deepEqual(queries, [48], "a successful first tier must not run the second");
});

test("an empty first tier escalates to the seven-day tier and reports its window", async () => {
  const windows: number[] = [];
  const adapter = newsWorkflow(
    {
      async execute(request) {
        windows.push(request.input.windowHours!);
        if (windows.length === 1) throw noCandidates();
        return { selected: selection() };
      },
    },
    editorialFake(),
  );

  const result = await adapter.run({ settingsSnapshot, lease });

  assert.equal(result.status, "review_ready");
  assert.equal((result as { windowHours: number }).windowHours, 24 * 7);
  assert.deepEqual(windows, [48, 24 * 7]);
});

test("every tier empty reports no_candidates rather than throwing", async () => {
  // Legacy signalled this by letting NoResearchCandidatesError escape into
  // news-scheduler.js's catch; the scheduler port models it as a normal
  // terminal outcome instead.
  let attempts = 0;
  const adapter = newsWorkflow(
    {
      async execute() {
        attempts += 1;
        throw noCandidates();
      },
    },
    {
      async generateReviewDraft() {
        throw new Error("must not generate a draft with no selection");
      },
    },
  );

  assert.deepEqual(await adapter.run({ settingsSnapshot, lease }), { status: "no_candidates" });
  assert.equal(attempts, 2);
});

test("a non-empty-tier failure surfaces immediately instead of escalating", async () => {
  // Retrying a provider exhaustion or a persistence failure against a wider
  // window would burn a second paid search on an error that has nothing to do
  // with the window.
  const failure = Object.assign(new Error("No AI provider completed searchNews"), {
    name: "AiProvidersExhaustedError",
  });
  let attempts = 0;
  const adapter = newsWorkflow(
    {
      async execute() {
        attempts += 1;
        throw failure;
      },
    },
    editorialFake(),
  );

  await assert.rejects(adapter.run({ settingsSnapshot, lease }), (error) => error === failure);
  assert.equal(attempts, 1);
});

// ---------------------------------------------------------------------------
// Draft generation inputs
// ---------------------------------------------------------------------------

test("draft generation receives the lease, language, channel and allowUnverified derived from the source", async () => {
  const drafts: unknown[] = [];
  const adapter = newsWorkflow(
    { async execute() { return { selected: selection({ source: { name: "Web", is_primary: false } }) }; } },
    editorialFake(drafts),
  );

  await adapter.run({ settingsSnapshot, lease });

  const draftInput = drafts[0] as Record<string, unknown>;
  // Nothing else asserts the evidence array actually reaching the editorial
  // port, so a regression passing [] would otherwise go uncaught.
  assert.deepEqual(
    draftInput.evidence,
    buildDraftEvidence(selection({ source: { name: "Web", is_primary: false } })),
  );
  assert.deepEqual(draftInput.lease, { name: "news-pipeline", ownerId: "owner-1" });
  assert.equal(draftInput.languageCode, "en");
  assert.equal(draftInput.channelId, "@channel");
  // Legacy: allowUnverified: !selected.source.is_primary
  assert.equal(draftInput.allowUnverified, true);
  assert.equal(draftInput.settingsSnapshot, settingsSnapshot);
});

test("a primary source is not treated as unverified", async () => {
  const drafts: unknown[] = [];
  const adapter = newsWorkflow(
    { async execute() { return { selected: selection() }; } },
    editorialFake(drafts),
  );

  await adapter.run({ settingsSnapshot, lease });

  assert.equal((drafts[0] as Record<string, unknown>).allowUnverified, false);
});

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

test("a pre-aborted signal prevents any research or draft work", async () => {
  const controller = new AbortController();
  const cancellation = new Error("shutting down");
  controller.abort(cancellation);
  let touched = false;

  const adapter = newsWorkflow(
    { async execute() { touched = true; return { selected: selection() }; } },
    editorialFake(),
  );

  await assert.rejects(
    adapter.run({ settingsSnapshot, lease, signal: controller.signal }),
    (error) => error === cancellation,
  );
  assert.equal(touched, false);
});

test("an abort between research and draft generation stops before generating", async () => {
  const controller = new AbortController();
  const cancellation = new Error("shutting down");
  let generated = false;

  const adapter = newsWorkflow(
    {
      async execute() {
        controller.abort(cancellation);
        return { selected: selection() };
      },
    },
    {
      async generateReviewDraft() {
        generated = true;
        return { draft: { id: "draft-1" }, generation: { draft: { body: "b" } } };
      },
    },
  );

  await assert.rejects(
    adapter.run({ settingsSnapshot, lease, signal: controller.signal }),
    (error) => error === cancellation,
  );
  assert.equal(generated, false, "a cancelled run must not produce a draft");
});

test("the signal is forwarded into both collaborators", async () => {
  const controller = new AbortController();
  let researchSignal: AbortSignal | undefined;
  let editorialSignal: AbortSignal | undefined;

  const adapter = newsWorkflow(
    {
      async execute(_request, signal) {
        researchSignal = signal;
        return { selected: selection() };
      },
    },
    {
      async generateReviewDraft(_input, signal) {
        editorialSignal = signal;
        return { draft: { id: "draft-1" }, generation: { draft: { body: "b" } } };
      },
    },
  );

  await adapter.run({ settingsSnapshot, lease, signal: controller.signal });

  assert.equal(researchSignal, controller.signal);
  assert.equal(editorialSignal, controller.signal);
});

// ---------------------------------------------------------------------------
// Pipeline lease ownership
// ---------------------------------------------------------------------------

test("a lease lost between research and generation fails before any generation tokens are spent", async () => {
  // src/pipeline.js calls heartbeat.assertOwned() here. Without it the run
  // executes a full paid generation under a lease it no longer owns and only
  // fails later at the create_review_draft SQL function.
  const lost = new Error("Pipeline lease ownership was lost");
  let generated = false;
  let researched = false;

  const adapter = newsWorkflow(
    { async execute() { researched = true; return { selected: selection() }; } },
    {
      async generateReviewDraft() {
        generated = true;
        return { draft: { id: "draft-1" }, generation: { draft: { body: "b" } } };
      },
    },
  );

  await assert.rejects(
    adapter.run({
      settingsSnapshot,
      lease,
      assertOwned: () => { if (researched) throw lost; },
    }),
    (error) => error === lost,
  );
  assert.equal(researched, true);
  assert.equal(generated, false);
});

test("ownership is re-checked at the top of every tier, as legacy did per pipeline run", async () => {
  const checks: number[] = [];
  let tier = 0;

  const adapter = newsWorkflow(
    {
      async execute() {
        tier += 1;
        if (tier === 1) throw noCandidates();
        return { selected: selection() };
      },
    },
    editorialFake(),
  );

  await adapter.run({
    settingsSnapshot,
    lease,
    assertOwned: () => { checks.push(tier); },
  });

  // Once before tier 1, once before tier 2, once before generation.
  assert.deepEqual(checks, [0, 1, 2]);
});

test("omitting assertOwned keeps the adapter working, so it stays an opt-in contract extension", async () => {
  const adapter = newsWorkflow(
    { async execute() { return { selected: selection() }; } },
    editorialFake(),
  );
  assert.equal((await adapter.run({ settingsSnapshot, lease })).status, "review_ready");
});

test("adapter is assignable to the exact port SchedulerApplicationModule requires", () => {
  const port: SchedulerNewsWorkflowApplicationPort = newsWorkflow(
    { async execute() { return { selected: selection() }; } },
    editorialFake(),
  );
  assert.equal(typeof port.run, "function");
});

// ---------------------------------------------------------------------------
// Refused drafts
// ---------------------------------------------------------------------------

/** Three ranked articles a window; `refusedIds` are those whose drafts break a rule. */
function refusingWorkflow(ranked: Record<number, string[]>, refusedIds: string[], rule = "too_many_sentences") {
  const searched: number[] = [];
  const drafted: string[] = [];
  const setAside: unknown[] = [];
  const gone = new Set<string>();
  const adapter = newsWorkflow(
    {
      async execute({ input }) {
        searched.push(input.windowHours!);
        const id = ranked[input.windowHours!]!.find((candidate) => !gone.has(candidate));
        if (!id) throw noCandidates();
        return { selected: selection({ article: { id } }) };
      },
      async setAsideArticle(article, refusal) {
        gone.add(article.id);
        setAside.push([article.id, refusal]);
      },
    },
    {
      async generateReviewDraft(input) {
        const { id } = input.article as { id: string };
        drafted.push(id);
        if (refusedIds.includes(id)) {
          throw Object.assign(
            new Error(`refused ${id}`, { cause: Object.assign(new Error("long"), { code: rule, measured: 7 }) }),
            { code: "draft_validation_failed" },
          );
        }
        return { draft: { id: `draft-${id}` }, generation: { draft: { body: "Preview body" } } };
      },
    },
  );
  return { run: (assertOwned?: () => void) => adapter.run({ settingsSnapshot, lease, assertOwned }), searched, drafted, setAside };
}

test("an article whose drafts are refused is set aside, and the next one is published", async () => {
  const { run, searched, drafted, setAside } = refusingWorkflow({ 48: ["a", "b"], 168: [] }, ["a"]);
  assert.equal(((await run()) as { draftId: string }).draftId, "draft-b");
  assert.deepEqual(searched, [48, 48]);
  assert.deepEqual(drafted, ["a", "b"]);
  assert.deepEqual(setAside, [["a", { reason: "too_many_sentences", measured: 7 }]]);
});

test("a window left empty by a refusal widens the search, and the refusal is reported when nothing is left", async () => {
  const wider = refusingWorkflow({ 48: ["a"], 168: ["a", "old"] }, ["a"]);
  const result = await wider.run();
  assert.equal((result as { windowHours: number }).windowHours, 168);
  assert.deepEqual(wider.searched, [48, 48, 168]);

  const nothing = refusingWorkflow({ 48: ["a"], 168: ["a"] }, ["a"]);
  await assert.rejects(nothing.run(), { code: "draft_validation_failed", message: "refused a" });
  assert.deepEqual(nothing.searched, [48, 48, 168]);
});

test("a run drafts at most three articles, and sets the last refused one aside too", async () => {
  const ids = ["a", "b", "c", "d"];
  const { run, drafted, setAside } = refusingWorkflow({ 48: ids, 168: ids }, ids);
  await assert.rejects(run(), { code: "draft_validation_failed", message: "refused c" });
  assert.deepEqual(drafted, ["a", "b", "c"]);
  assert.equal(setAside.length, 3);
});

test("a refusal no rule explains ends the run and costs no article", async () => {
  const { run, drafted, setAside } = refusingWorkflow({ 48: ["a", "b"], 168: [] }, ["a"], "our_own_defect");
  await assert.rejects(run(), { code: "draft_validation_failed" });
  assert.deepEqual([drafted, setAside], [["a"], []]);
});

test("a refusal is reported when an outage came before it, in a window that a wider one made good", async () => {
  const outage = Object.assign(noCandidates(), { code: "story_deduplication_unavailable" });
  const results = [outage, selection(), noCandidates()];
  const adapter = newsWorkflow(
    {
      async execute() {
        const next = results.shift()!;
        if (next instanceof Error) throw next;
        return { selected: next };
      },
      async setAsideArticle() {},
    },
    {
      async generateReviewDraft() {
        throw Object.assign(new Error("refused"), { code: "draft_validation_failed", cause: { code: "headline_missing" } });
      },
    },
  );
  await assert.rejects(adapter.run({ settingsSnapshot, lease }), { code: "draft_validation_failed" });
  assert.equal(results.length, 0);
});

test("a run that lost its lease while drafting sets no article aside", async () => {
  const { run, drafted, setAside, searched } = refusingWorkflow({ 48: ["a", "b"], 168: [] }, ["a"]);
  await assert.rejects(run(() => { if (drafted.length) throw new Error("lease lost"); }), /lease lost/);
  assert.deepEqual([searched, setAside], [[48], []]);
});

test("any other failure while drafting ends the run at once", async () => {
  const adapter = newsWorkflow(
    { async execute() { return { selected: selection() }; } },
    { async generateReviewDraft() { throw Object.assign(new Error("quota"), { code: "ai_providers_exhausted" }); } },
  );
  await assert.rejects(adapter.run({ settingsSnapshot, lease }), /quota/);
});
