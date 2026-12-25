import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  executePipelineCommand,
  parsePipelineCommand,
  type PipelineCommandDependencies,
} from "../../src/composition/pipeline-cli.js";

/** The lease rules of `pipeline:run`; the whole command runs in checks/integration/operator-commands.ts. */
function rig(overrides: Partial<PipelineCommandDependencies["lease"]> = {}, researchMs = 0) {
  const calls: string[] = [];
  const lines: string[] = [];
  const dependencies = {
    research: {
      async execute() {
        calls.push("research");
        await delay(researchMs);
        return {
          runId: "run",
          feedErrors: [],
          selected: {
            article: { id: "article" },
            source: { name: "Wire", is_primary: true },
            canonicalUrl: "https://example.com/story",
            evidenceText: "text",
          },
        };
      },
    },
    workflow: {
      async generateReviewDraft() {
        calls.push("draft");
        return { draft: { id: "draft", body: "Body" }, generation: {} };
      },
      async publishApprovedDraft() {
        throw new Error("a manual run never publishes");
      },
    },
    drafts: {
      async approveDraft() {
        throw new Error("a manual run never approves");
      },
    },
    lease: {
      acquire: async () => true,
      renew: async () => true,
      release: async () => {
        calls.push("release");
        return true;
      },
      ...overrides,
    },
    heartbeatIntervalMs: 5,
    write: (line: string) => void lines.push(line),
  } as unknown as PipelineCommandDependencies;
  return { calls, lines, dependencies, run: () => executePipelineCommand(parsePipelineCommand([], {}), dependencies) };
}

test("a pipeline run that loses its lease stops before it pays for a draft", async () => {
  for (const [renew, message] of [
    [async () => false, /ownership was lost/],
    [async () => { throw new Error("database is gone"); }, /could not be renewed/],
  ] as const) {
    const { calls, lines, run } = rig({ renew }, 50);
    await assert.rejects(run(), message);
    assert.deepEqual(calls, ["research", "release"]);
    assert.deepEqual(lines, []);
  }
});

test("an automatic run that loses its lease while drafting never publishes", async () => {
  for (const draft of [
    async () => ({ draft: { id: "draft", body: "Body" }, generation: {} }),
    async () => { throw new Error("the draft was refused"); },
  ]) {
    const calls: string[] = [];
    const base = rig();
    let drafting = false;
    const dependencies = {
      ...base.dependencies,
      telegramConfig: () => ({ channelId: "@channel" }),
      workflow: {
        async generateReviewDraft() {
          drafting = true;
          await delay(50);
          return draft();
        },
        publishApprovedDraft: async () => void calls.push("publish"),
      },
      drafts: { approveDraft: async () => void calls.push("approve") },
      lease: { ...base.dependencies.lease, renew: async () => !drafting },
    } as unknown as PipelineCommandDependencies;
    await assert.rejects(
      executePipelineCommand(
        parsePipelineCommand([], { APPROVAL_POLICY: "automatic" }),
        dependencies,
      ),
      /ownership was lost/,
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(base.lines, []);
    assert.equal(base.calls.at(-1), "release");
  }
});

test("a pipeline run leaves a busy lease alone", async () => {
  const { calls, run } = rig({ acquire: async () => false });
  await assert.rejects(run(), /^Error: Pipeline "daily-news-pipeline" is already running$/);
  assert.deepEqual(calls, []);
});

test("a failed release does not hide a finished draft", async () => {
  const { lines, run } = rig({
    release: async () => {
      throw new Error("database is gone");
    },
  });
  assert.equal(await run(), "pipeline_review_ready");
  assert.equal(lines.at(-1), "Body");
});

test("pipeline arguments keep their defaults and refuse nonsense", () => {
  assert.deepEqual(parsePipelineCommand([], {}), {
    query: "important AI developments",
    keywords: ["AI", "model", "research", "agent"],
    windowHours: 48,
    approvalPolicy: "manual",
  });
  assert.deepEqual(
    parsePipelineCommand(
      ["--keywords", " a, ,b", "--query", "q", "--window-hours", "1.5"],
      { APPROVAL_POLICY: " Automatic " },
    ),
    { query: "q", keywords: ["a", "b"], windowHours: 1.5, approvalPolicy: "automatic" },
  );
  assert.throws(() => parsePipelineCommand(["--keywords"], {}), /--keywords requires a value/);
});
