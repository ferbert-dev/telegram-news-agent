import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { draftRefusal } from "../../src/editorial/draft-refusal.js";
import { LegacyEditorialDraftGateway } from "../../src/editorial/legacy-editorial-draft.gateway.js";
import { validateMessage } from "../../src/telegram/transport/telegram-bot-api.client.js";

// On the integration stage a scheduled run ended with `draft_validation_failed`
// twice over, and nothing said which rule had refused the answers.
const A = "https://a.example/story";
const SECRET = "https://secret.example/quoted";

function answer(changes: Record<string, unknown> = {}) {
  return {
    headline: "Bridge opens",
    telegramText: `Bridge opens\n\nThe bridge opens on Monday.\n\nSources:\n${A}`,
    claims: [{ text: "Bridge opens", sourceUrl: A }],
    sourceUrls: [A],
    caveat: "One source.",
    ...changes,
  };
}

async function draft(answers: unknown[], log?: Pick<Console, "info">) {
  const raw: string[] = [];
  const queue = [...answers];
  const gateway = new LegacyEditorialDraftGateway({
    aiProvider: {
      async generateStructured() {
        return { value: queue.shift(), provider: "openai", model: "m1", usageEvents: [] };
      },
    },
    model: "m1",
    repository: { createReviewDraft: async () => assert.fail("the gateway saves nothing itself") },
    log: log ?? { info: (line: unknown) => void raw.push(String(line)) },
  } as never);
  const outcome = await gateway
    .generate({
      article: { id: "article-1", title: "Bridge", canonical_url: A },
      evidence: [{ url: A, title: "Bridge", text: "It opens.", primary: true }],
      languageCode: "en",
      channelId: "@news",
    } as never)
    .then(() => "drafted", (error: { code?: string }) => error.code);
  const refused = raw
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(({ event }) => event === "draft_refused");
  return { outcome, refused, raw: raw.join("\n") };
}

test("every rule that refuses a draft is named in the log, without the draft's text", async () => {
  const cases: Array<[unknown, string, number | null]> = [
    [answer({ telegramText: "Bridge opens\n\nA b. C d. E f. G h. I j. K l." }), "too_many_sentences", 6],
    [answer({ telegramText: `Bridge opens\n\n${"word ".repeat(130)}` }), "too_many_words", 132],
    [answer({ claims: [{ text: "Something else", sourceUrl: A }] }), "headline_not_a_claim", null],
    [answer({ headline: "   ", claims: [{ text: " ", sourceUrl: A }] }), "headline_missing", null],
    [answer({ claims: [{ text: "Bridge opens", sourceUrl: SECRET }] }), "claim_source_unsupported", null],
    [answer({ sourceUrls: [A, SECRET] }), "listed_source_unsupported", null],
    [answer({ claims: [{ text: "Bridge opens", sourceUrl: "secret" }] }), "schema:claims.sourceUrl:invalid_format", null],
    [answer({ headline: "secret ".repeat(40) }), "schema:headline:too_big", null],
    // Fits until the byline is added.
    [answer({ telegramText: `Bridge opens ${A} ${"w".repeat(4096 - 14 - A.length)}` }), "schema:telegramText:too_big", null],
  ];
  for (const [bad, reason, measured] of cases) {
    const { outcome, refused, raw } = await draft([bad, bad]);
    assert.equal(outcome, "draft_validation_failed", reason);
    assert.deepEqual(
      refused,
      [1, 2].map((attempt) => ({
        event: "draft_refused", article_id: "article-1", attempt, provider: "openai", reason, measured,
      })),
    );
    assert.doesNotMatch(raw, /secret/);
  }
});

test("a message that its hashtags make too long is named, an unknown error is not quoted", () => {
  assert.throws(() => validateMessage("w".repeat(4097)), (error) => {
    assert.deepEqual(draftRefusal(error), { reason: "message_too_long", measured: null });
    return true;
  });
  for (const error of [new Error("secret"), Object.assign(new Error("x"), { code: "secret" }), null]) {
    assert.deepEqual(draftRefusal(error), { reason: "other", measured: null });
  }
});

test("a first refusal is logged also when the second answer is accepted, and an accepted draft logs none", async () => {
  const recovered = await draft([null, answer()]);
  assert.equal(recovered.outcome, "drafted");
  assert.deepEqual(recovered.refused.map(({ attempt }) => attempt), [1]);
  assert.match(String(recovered.refused[0]!.reason), /^schema:headline:invalid_type,/);

  assert.deepEqual((await draft([answer()])).refused, []);
});

test("a logger that throws does not change what happens to the draft", async () => {
  const log = { info: () => { throw new Error("log is gone"); } };
  assert.equal((await draft([null, answer()], log)).outcome, "drafted");
  assert.equal((await draft([null, null], log)).outcome, "draft_validation_failed");
});

test("the production inspection lets the drafting lines through its log filter", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/deploy.yml", import.meta.url), "utf8");
  const filter = /grep -Ei '([^']*\|scheduler\|[^']*)'/.exec(workflow)?.[1]?.split("|") ?? [];
  for (const event of ["draft_refused", "evidence_corroboration", "editorial_pass"]) {
    assert.ok(filter.includes(event), event);
  }
});
