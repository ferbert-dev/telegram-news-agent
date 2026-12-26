import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

/**
 * The excluded-topic check before publishing, legacy against typed.
 *
 * `src/settings/domain/excluded-topic-classification.ts` replaces the part of
 * the frozen `src/excluded-topic-policy.js` that the typed check still used.
 * Both checks get the same draft and the same answer here. They must ask the
 * same question and decide the same.
 */

import * as legacy from "../../src/excluded-topic-policy.js";
import { evaluateFinalPublicationPolicy } from "../../src/publication-policy.js";
import { LegacyEditorialPublicationPolicyGateway } from "../../src/editorial/legacy-editorial-publication-policy.gateway.js";
import * as typed from "../../src/settings/domain/excluded-topic-classification.js";

const TEXT = "Tank brigades advanced overnight.\n\nSecond paragraph.";
const USAGE = [{ provider: "openai", model: "test-model", operation: "excluded_topic_publication_veto" }];
const assessed = (relation: unknown, topicCode: unknown = "war_conflict") => ({ assessments: [{ topicCode, relation }] });

type Request = Record<string, unknown>;

/** Runs one draft through both checks and returns the requests and decisions. */
async function compareWithBoth(answer: () => unknown, excludedTopicCodes: string[] = ["war_conflict"]) {
  const provider = (requests: Request[]) => ({
    async generateStructured(request: Request) {
      requests.push(request);
      return answer();
    },
  });
  const oldRequests: Request[] = [];
  const newRequests: Request[] = [];
  const oldDecision = await evaluateFinalPublicationPolicy({
    repository: { async recordAiUsage() {} },
    aiProvider: provider(oldRequests),
    draft: { body: TEXT, article_id: "article-1" },
    channelId: "@channel",
    excludedTopicCodes,
  } as never) as Record<string, unknown>;
  const newDecision = await new LegacyEditorialPublicationPolicyGateway({
    aiProvider: provider(newRequests) as never,
  }).evaluate({
    draftId: "draft-1",
    articleId: "article-1",
    channelId: "@channel",
    content: { text: TEXT },
    settings: { version: 1, excludedTopicCodes },
  } as never) as unknown as Record<string, unknown>;
  return { oldRequests, newRequests, oldDecision, newDecision };
}

/** The typed check names the kind of refusal in `decision`, the old one in `classification`. */
function inTypedWords({ classification, ...decision }: Record<string, unknown>) {
  if (decision.decision === "allow") return decision;
  const kinds: Record<string, string> = { main_subject: "block", uncertain: "uncertain", classifier_error: "error" };
  return { ...decision, decision: kinds[String(classification)] };
}

test("the typed question and answer schemas equal the legacy ones", () => {
  assert.equal(typed.EXCLUDED_TOPIC_POLICY_PROMPT_VERSION, legacy.EXCLUDED_TOPIC_POLICY_PROMPT_VERSION);
  assert.deepEqual(typed.EXCLUDED_TOPIC_CLASSIFICATION_JSON_SCHEMA, legacy.EXCLUDED_TOPIC_CLASSIFICATION_JSON_SCHEMA);
  assert.deepEqual(z.toJSONSchema(typed.ExcludedTopicClassification), z.toJSONSchema(legacy.ExcludedTopicClassification));
  for (const codes of [[], ["war_conflict"], [" WAR_conflict ", "war_conflict"]]) {
    assert.deepEqual(typed.excludedTopicDefinitions(codes), legacy.excludedTopicDefinitions(codes));
  }
  assert.throws(() => typed.excludedTopicDefinitions(["sports"]), /Unknown excluded topic code: sports/);
  assert.throws(() => legacy.excludedTopicDefinitions(["sports"]), /Unknown excluded topic code: sports/);
});

test("the typed answer schema accepts and refuses exactly what the legacy one does", () => {
  const answers: Array<[unknown, boolean]> = [
    [assessed("main_subject"), true],
    [assessed("incidental"), true],
    [assessed("unrelated"), true],
    [assessed("uncertain"), true],
    [{ ...assessed("unrelated"), extra: true }, true],
    [{ assessments: [...assessed("unrelated").assessments, ...assessed("uncertain", "other").assessments] }, true],
    [assessed("primary"), false],
    [assessed(undefined), false],
    [assessed("unrelated", ""), false],
    [assessed("unrelated", 1), false],
    [{ assessments: [] }, false],
    [{ assessments: null }, false],
    [{}, false],
    [null, false],
  ];
  for (const [answer, accepted] of answers) {
    const now = typed.ExcludedTopicClassification.safeParse(answer);
    const before = legacy.ExcludedTopicClassification.safeParse(answer);
    assert.equal(now.success, accepted, JSON.stringify(answer));
    assert.equal(before.success, accepted, JSON.stringify(answer));
    assert.deepEqual(now.data, before.data);
    assert.deepEqual(now.error?.issues, before.error?.issues);
  }
});

test("both checks ask the same question and decide the same", async () => {
  const reply = (value: unknown, provider = "openai", model = "test-model") => () => ({ value, provider, model, usageEvents: USAGE });
  const cases: Array<[string, () => unknown, string]> = [
    ["main subject", reply(assessed("main_subject")), "block"],
    ["uncertain", reply(assessed("uncertain")), "uncertain"],
    ["incidental", reply(assessed("incidental")), "allow"],
    ["unrelated", reply(assessed("unrelated")), "allow"],
    ["another topic", reply(assessed("unrelated", "sports")), "uncertain"],
    ["no assessment", reply({ assessments: [] }), "uncertain"],
    ["no value", reply(undefined), "uncertain"],
    ["unsafe names", reply(assessed("main_subject"), "bad name", "bad model"), "block"],
    ["provider down", () => { throw new Error("provider down"); }, "error"],
  ];
  for (const [name, answer, decision] of cases) {
    const { oldRequests, newRequests, oldDecision, newDecision } = await compareWithBoth(answer);
    assert.equal(newDecision.decision, decision, name);
    assert.deepEqual(newDecision, inTypedWords(oldDecision), name);

    assert.equal(oldRequests.length, 1, name);
    assert.equal(newRequests.length, 1, name);
    const { zodSchema: oldZod, ...oldRest } = oldRequests[0]!;
    const { zodSchema: newZod, ...newRest } = newRequests[0]!;
    assert.deepEqual(newRest, oldRest, name);
    assert.equal(oldZod, legacy.ExcludedTopicClassification);
    assert.equal(newZod, typed.ExcludedTopicClassification);
  }
});

test("neither check asks anything when no topic is excluded", async () => {
  const { oldRequests, newRequests, oldDecision, newDecision } = await compareWithBoth(() => assert.fail("asked"), []);
  assert.equal(oldRequests.length + newRequests.length, 0);
  assert.deepEqual(newDecision, oldDecision);
  assert.equal(newDecision.decision, "allow");
});
