import assert from "node:assert/strict";
import test from "node:test";

import { z } from "zod";

import * as legacyContract from "../../src/draft-contract.js";
import { generateDraft as legacyGenerateDraft } from "../../src/draft.js";
import { appendEditorCredit as legacyEditorCredit } from "../../src/editor.js";
import { generateDraft } from "../../src/editorial/baseline-draft.js";
import { LegacyEditorialDraftGateway } from "../../src/editorial/legacy-editorial-draft.gateway.js";
import { appendEditorCredit, DEFAULT_NEWS_EDITOR } from "../../src/editorial/news-editor.js";
import * as contract from "../../src/editorial/telegram-draft.schema.js";

/**
 * Runs `generateDraft` of the frozen `src/draft.js` beside its typed version:
 * the same question to the model, the same rows for the repository, the same
 * result, and the same refusals.
 *
 * One difference is on purpose: the typed one tells the model why its first
 * answer was refused, and hands back an answer that was only too long. `run`
 * takes both out of the second question, and fails when one is missing.
 *
 * The frozen function is told that its own editorial pass is off, as the draft
 * gateway always told it. The typed one has no such pass, so equal results here
 * prove that nothing was lost with it.
 */
type Json = Record<string, unknown>;
type Generate = (input: Json) => Promise<Json>;

const A = "https://a.example/story";
const B = "https://b.example/story";

const CATALOG = [
  { code: "science", label: "Science", description: "Research", hashtag: { en: "#Science", uk: "#Наука", de: "#Wissenschaft" } },
  { code: "world", label: "World", hashtag: "#WorldNews" },
  { code: "nature", label: " Nature ", description: null, hashtags: { uk: "#Природа" } },
  { code: "old", label: "Old", hashtag: "#Old", enabled: false },
];

function answer(changes: Json = {}): Json {
  return {
    headline: "Bridge opens",
    telegramText: `Bridge opens\n\nThe bridge opens on Monday.\n\nSources:\n${A}`,
    claims: [{ text: "Bridge opens", sourceUrl: A }],
    sourceUrls: [A],
    caveat: "One source.",
    topicTags: [{ code: "world", confidence: 0.7 }, { code: "science", confidence: 0.9 }],
    ...changes,
  };
}

const USAGE = {
  provider: "openai", providerResponseId: "r1", model: "m1", operation: "editorial_draft", inputTokens: 5,
  cachedInputTokens: 1, outputTokens: 7, reasoningTokens: 2, webSearchCalls: 0, estimatedCostUsd: 0.1, pricing: { tier: "x" },
};

const REFUSAL_NOTE = /\nYour previous answer to this task was refused: .+$/su;

type Reply = { value: unknown } | { fails: Error } | { text: string | undefined };

/** Whether an answer was handed back with tagging on (true) and with it off (false). */
const handedBack = new Set<boolean>();

/** One run with everything it asked, wrote and answered, in order. */
async function run(generate: Generate, input: Json, replies: Reply[], { direct = false, usageFails = false, explains = false } = {}) {
  let questions = 0;
  const withoutNote = (instruction: unknown) => {
    questions += 1;
    assert.equal(REFUSAL_NOTE.test(String(instruction)), explains && questions > 1);
    return String(instruction).replace(REFUSAL_NOTE, "");
  };
  // The refused answer goes with the note that speaks of it, and only then.
  const withoutAnswer = (instruction: unknown, { previousAnswer, ...question }: Json) => {
    if (previousAnswer) {
      // It comes without its topics, so with tagging on the model must be told to choose them again.
      assert.equal("topicTags" in (previousAnswer as Json), false);
      assert.equal(String(instruction).includes("Choose topicTags again"), "articleTagging" in question);
      handedBack.add("articleTagging" in question);
    }
    assert.equal(previousAnswer !== undefined, String(instruction).includes("supplied as previousAnswer"));
    return question;
  };
  const events: unknown[] = [];
  const traceIds: unknown[] = [];
  const queue = [...replies];
  const next = () => {
    const reply = queue.shift();
    assert.ok(reply, "asked more often than expected");
    if ("fails" in reply) throw reply.fails;
    return reply;
  };
  const provider = {
    async generateStructured({ zodSchema, traceId, ...request }: Json) {
      traceIds.push(traceId);
      request.input = withoutAnswer(request.systemInstruction, request.input as Json);
      request.systemInstruction = withoutNote(request.systemInstruction);
      events.push({ asked: structuredClone(request), accepts: z.toJSONSchema(zodSchema as z.ZodType) });
      const reply = next();
      return { value: (reply as { value: unknown }).value, provider: "openai", model: "m1", usageEvents: [null, USAGE] };
    },
  };
  const client = {
    models: {
      async generateContent(request: Json) {
        const asked = structuredClone(request) as { config: Json; contents: string };
        asked.contents = JSON.stringify(withoutAnswer(asked.config.systemInstruction, JSON.parse(asked.contents)));
        asked.config.systemInstruction = withoutNote(asked.config.systemInstruction);
        events.push({ askedDirectly: asked });
        return { text: (next() as { text?: string }).text };
      },
    },
  };
  const repository = {
    async recordAiUsage(usage: Json) {
      events.push({ usage });
      if (usageFails) throw new Error("no usage table");
      return { id: "usage" };
    },
    async createReviewDraft(draft: Json) {
      // Written by the frozen function only, and read by nobody: a new draft is
      // always in review, and the typed repository has no such field.
      const { status = "review", ...row } = draft;
      assert.equal(status, "review");
      // As pairs, so that a key with no value differs from a missing one.
      events.push({ saved: Object.entries(row) });
      return { id: "draft", ...row };
    },
  };
  const before = JSON.stringify(input);
  let outcome: unknown;
  try {
    const result = await generate({
      ...(direct ? { client } : { aiProvider: provider }),
      model: "direct-model",
      repository,
      ...input,
    });
    outcome = {
      baselineDraft: result.baselineDraft, saved: { ...(result.saved as Json), status: null },
      provider: result.provider, model: result.model,
    };
  } catch (error) {
    const { name, message, code, traceId, cause } = error as Error & { code?: unknown; traceId?: unknown };
    if (code === "draft_validation_failed" && !direct) assert.equal(traceId, traceIds.at(-1));
    outcome = { name, message, code, traced: typeof traceId, cause: (cause as Error | undefined)?.message };
  }
  assert.equal(JSON.stringify(input), before, "the input was changed");
  assert.equal(new Set(traceIds).size, traceIds.length, "every attempt has its own trace");
  return { events, outcome };
}

async function same(input: Json, replies: Reply[], options?: { direct?: boolean; usageFails?: boolean }) {
  const legacy = await run(
    (args) => (legacyGenerateDraft as unknown as Generate)({ ...args, editorialEnrichment: { state: "off" } }),
    input, replies, options,
  );
  const typed = await run(generateDraft as unknown as Generate, input, replies, { ...options, explains: true });
  assert.deepEqual(typed, legacy, JSON.stringify({ input, replies }).slice(0, 600));
  return typed as { events: Json[]; outcome: Json };
}

const article = { id: "article-1", title: "Bridge", canonical_url: A, published_at: "2026-12-26T10:00:00Z", search_run_id: "run-1" };
const evidence = (status?: string, primary = true) => [
  { url: A, title: "Bridge", text: "It opens on Monday.", primary, ...(status ? { verificationStatus: status } : {}) },
  { url: B, title: "Other", text: "More.", primary: true },
];
const SETTINGS = { channelId: "@news", languageCode: "en", topicCodes: ["science"], customTopics: [], excludedTopicCodes: [], version: 3 };
const base = { article, evidence: evidence() };
const saved = (result: { events: Json[] }) => {
  const rows = result.events.filter((event) => "saved" in event);
  assert.equal(rows.length, 1);
  return Object.fromEntries(rows[0]!.saved as Array<[string, unknown]>);
};

test("every kind of source, language and tagging state gives the same draft", async () => {
  const versions = new Set<unknown>();
  const instructions = new Set<unknown>();
  for (const languageCode of ["en", "uk", "de", undefined]) {
    for (const status of [undefined, "primary_source", "web_source", "web_search_summary", "unverified_community", "unknown"]) {
      for (const state of ["off", "collect", "enabled", undefined]) {
        for (const editor of [undefined, DEFAULT_NEWS_EDITOR, { key: "anna", name: "Anna Lee" }]) {
          const result = await same(
            {
              ...base, languageCode, editor, evidence: evidence(status), allowUnverified: true,
              articleTagging: state && { state, catalog: CATALOG },
              lease: { name: "news", ownerId: "me" }, newsSettings: { ...SETTINGS, languageCode: languageCode ?? "en" },
            },
            [{ value: answer() }],
          );
          const row = saved(result);
          versions.add(row.prompt_version);
          instructions.add((result.events[0]!.asked as Json).systemInstruction);
          assert.equal("topic_assignments" in row, state === "collect" || state === "enabled");
          assert.equal(/#\S+$/.test(String(row.body)), state === "enabled");
          assert.equal(JSON.parse(String(row.reviewer_notes)).editorial_enrichment.status, "disabled");
        }
      }
    }
  }
  assert.equal(versions.size, 4);
  // Four kinds of source, three languages, with and without topics.
  assert.equal(instructions.size, 24);
});

test("only primary sources are used unless the caller allows others", async () => {
  for (const [sources, refused] of [
    [evidence(), false], [evidence("web_source"), true], [evidence("web_search_summary"), true],
    [evidence("unverified_community"), true], [evidence(undefined, false), true], [[], true],
  ] as const) {
    const { outcome, events } = await same({ ...base, evidence: sources }, [{ value: answer() }]);
    assert.equal(outcome.message, refused ? "Draft generation requires primary-source evidence" : undefined);
    if (refused) assert.equal(events.length, 0, "refused before the model is paid");
  }
  const { outcome } = await same({ ...base, evidence: [], allowUnverified: true }, []);
  assert.match(String(outcome.message), /requires primary-source/);
  // Not marked primary and not described: treated as a rumour.
  assert.equal(
    saved(await same({ ...base, evidence: evidence(undefined, false), allowUnverified: true }, [{ value: answer() }])).prompt_version,
    "telegram-unverified-trend-v4",
  );
});

test("the weakest source decides, wherever it stands", async () => {
  const strongestFirst = ["primary_source", "web_source", "web_search_summary", "unverified_community"];
  const versions = ["telegram-grounded-v4", "telegram-web-grounded-v3", "telegram-web-search-grounded-v3", "telegram-unverified-trend-v4"];
  for (const [left, first] of strongestFirst.entries()) {
    for (const [right, second] of strongestFirst.entries()) {
      const sources = evidence(first).map((item, index) => (index ? { ...item, verificationStatus: second } : item));
      const row = saved(await same({ ...base, evidence: sources, allowUnverified: true }, [{ value: answer() }]));
      assert.equal(row.prompt_version, versions[Math.max(left, right)], `${first}, ${second}`);
      assert.equal(String(row.body).startsWith("UNVERIFIED TREND: "), Math.max(left, right) === 3);
    }
  }
});

test("a broken call is refused before the model is asked", async () => {
  for (const [changes, expected] of [
    [{ article: undefined }, /Article is required/],
    [{ article: { title: "x" } }, /Article is required/],
    [{ languageCode: "fr" }, /languageCode must be/],
    [{ articleTagging: { state: "maybe" } }, /state must be/],
    [{ articleTagging: { state: "enabled", catalog: [{ code: "science", hashtag: "#S" }] } }, /label must be text/],
    [{ articleTagging: { state: "enabled", catalog: [CATALOG[0], CATALOG[0]] } }, /Duplicate article tag/],
  ] as const) {
    const { events, outcome } = await same({ ...base, ...changes }, []);
    assert.equal(events.length, 0);
    assert.match(String(outcome.message), expected);
  }
});

test("an answer that breaks the rules is asked for once more, a failed call is not", async () => {
  const bad = { value: answer({ sourceUrls: ["https://c.example/"] }) };
  const asked = (events: Json[]) => events.filter((event) => "asked" in event).length;

  const recovered = await same(base, [bad, { value: answer() }]);
  assert.equal(asked(recovered.events), 2);
  saved(recovered);

  for (const broken of [bad, { value: null }, { value: undefined }, { value: answer({ headline: 5 }) }]) {
    const failed = await same(base, [broken, broken]);
    assert.equal(asked(failed.events), 2);
    assert.equal(failed.outcome.code, "draft_validation_failed");
    assert.equal(failed.outcome.traced, "string");
    assert.ok(failed.outcome.cause);
    assert.ok(failed.events.every((event) => !("saved" in event)));
  }

  for (const replies of [[{ fails: new Error("quota") }], [bad, { fails: new Error("quota") }]]) {
    const failed = await same(base, replies);
    assert.equal(asked(failed.events), replies.length);
    assert.equal(failed.outcome.message, "quota");
  }
});

test("wrong topics cost the hashtags, not the draft", async () => {
  for (const topicTags of [
    undefined, null, "science", [{ code: "made-up", confidence: 1 }], [{ code: "old", confidence: 1 }],
    [{ code: "science", confidence: 2 }], [{ code: "science", confidence: 1 }, { code: "science", confidence: 1 }],
    ["science", "world", "nature", "science"].map((code) => ({ code, confidence: 1 })),
  ]) {
    const row = saved(await same(
      { ...base, articleTagging: { state: "enabled", catalog: CATALOG } }, [{ value: answer({ topicTags }) }],
    ));
    assert.deepEqual(row.topic_assignments, []);
    assert.doesNotMatch(String(row.body), /#/);
    assert.equal(JSON.parse(String(row.reviewer_notes)).topic_tagging_diagnostic, "invalid_assignments_discarded");
  }
});

test("usage is recorded for every attempt and never stops a draft", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const bad = { value: answer({ claims: [] }) };
  for (const newsSettings of [undefined, null, SETTINGS]) {
    const { events } = await same({ ...base, newsSettings }, [bad, { value: answer() }]);
    const usage = events.filter((event) => "usage" in event).map((event) => event.usage as Json);
    assert.equal(usage.length, 2);
    assert.equal(usage[0]!.telegramChannelId, newsSettings ? "@news" : null);
    assert.equal(usage[0]!.articleId, "article-1");
    assert.equal(usage[0]!.searchRunId, "run-1");
  }
  assert.equal(warnings.mock.callCount(), 0);
  saved(await same({ ...base, article: { id: "a" } }, [{ value: answer() }], { usageFails: true }));
  assert.equal(warnings.mock.callCount(), 2);
  assert.deepEqual(warnings.mock.calls[0]!.arguments, warnings.mock.calls[1]!.arguments);
  // Settings that cannot be stored stop the draft in both.
  const { outcome } = await same({ ...base, newsSettings: { ...SETTINGS, version: 0 } }, [{ value: answer() }]);
  assert.match(String(outcome.message), /version must be/);
});

test("without a provider the Gemini client is asked directly", async () => {
  const row = saved(await same(base, [{ text: JSON.stringify(answer()) }], { direct: true }));
  assert.equal(row.model, "direct-model");
  for (const [text, expected] of [[undefined, /no structured draft/], ["", /no structured draft/], ["{", /invalid JSON/]] as const) {
    assert.match(String((await same(base, [{ text }], { direct: true })).outcome.message), expected);
  }
  assert.equal((await same(base, [{ text: "null" }, { text: "[]" }], { direct: true })).outcome.code, "draft_validation_failed");
});

test("the mark of a rumour stays within the headline limit", async () => {
  const headlines = [
    "Bridge opens", "UNVERIFIED TREND: Bridge opens", "UNVERIFIED TREND", "Bridge: UNVERIFIED TREND", "НЕПЕРЕВІРЕНИЙ ТРЕНД: Міст",
    // The cut falls before, inside and after an emoji.
    ...[90, 98, 99, 100, 101, 102, 103, 120].map((length) => `${"x".repeat(length - 2)}🙂`), "x".repeat(120), "🙂".repeat(60),
  ];
  for (const languageCode of ["en", "uk", "de"]) {
    for (const headline of headlines) {
      for (const text of [`${headline}\r\nIt opens. ${A}`, `It opens. ${A}`, headline]) {
        const { outcome } = await same(
          { ...base, languageCode, evidence: evidence("unverified_community"), allowUnverified: true },
          [{ value: answer({ headline, telegramText: text, claims: [{ text: headline, sourceUrl: A }] }) }],
        );
        const draft = outcome.baselineDraft as { headline: string; telegramText: string };
        assert.ok(draft.headline.length <= 120 && !/\p{Surrogate}/u.test(draft.headline), headline);
        assert.ok(draft.telegramText.startsWith(draft.headline));
      }
    }
  }
});

test("a text that outgrows a message with the byline or hashtags is refused", async () => {
  const overhead = `Bridge opens\n\n\n${A}`.length;
  let accepted = 0;
  let refused = 0;
  for (let length = 4000; length <= 4096; length += 4) {
    const value = answer({ telegramText: `Bridge opens\n\n${"x".repeat(length - overhead)}\n${A}` });
    const { outcome } = await same({ ...base, articleTagging: { state: "enabled", catalog: CATALOG } }, [{ value }, { value }]);
    if (outcome.code) refused += 1;
    else accepted += 1;
  }
  assert.ok(accepted > 0 && refused > 0);
});

test("the byline is put in the same place", () => {
  const editors = [DEFAULT_NEWS_EDITOR, { key: "anna", name: "Anna Lee" }, { ...DEFAULT_NEWS_EDITOR, name: "Other" }, { ...DEFAULT_NEWS_EDITOR, key: "other" }];
  const texts = [
    "", " Text ", "Text\nSource:\nx", "Text\n\n Sources: \n x", "Text\nQuelle:\nx", "Text\nQuellen:\nx", "Text\nДжерело:\nx",
    "Text\nДжерела:\nx\nSources:\ny", "Text\nSOURCES:\nx", "Sources:\nx", "Text Sources:\nx", "Text\nSources: x",
    "Text\n\nFound and prepared for you by Michail Honest", "Знайшов і підготував для вас: Anna Lee.", "x".repeat(4096),
  ];
  const attempt = (action: () => string) => {
    try {
      return action();
    } catch (error) {
      return { refused: (error as Error).message };
    }
  };
  for (const editor of editors) {
    for (const languageCode of ["en", "uk", "de", "fr", undefined]) {
      for (const text of texts) {
        assert.deepEqual(
          attempt(() => appendEditorCredit(text, editor, languageCode)),
          attempt(() => legacyEditorCredit(text, editor, languageCode)),
          JSON.stringify({ text: text.slice(0, 80), editor, languageCode }),
        );
      }
    }
  }
});

test("the shapes sent to the provider are the same", () => {
  assert.deepEqual(contract.BASE_TELEGRAM_DRAFT_JSON_SCHEMA, legacyContract.BASE_TELEGRAM_DRAFT_JSON_SCHEMA);
  assert.deepEqual(contract.TELEGRAM_DRAFT_JSON_SCHEMA, legacyContract.TELEGRAM_DRAFT_JSON_SCHEMA);
});

test("the gateway returns the same draft with either version behind it", async () => {
  const generate = async (state: string, generator?: Generate) => {
    const asked: unknown[] = [];
    const gateway = new LegacyEditorialDraftGateway(
      {
        aiProvider: {
          async generateStructured({ schemaName }: Json) {
            asked.push(schemaName);
            return { value: answer(), provider: "openai", model: "m1", usageEvents: [USAGE] };
          },
        },
        model: "m1",
        repository: {
          createReviewDraft: async () => assert.fail("the gateway saves nothing itself"),
          listEnabledArticleTags: async () => CATALOG as never,
        },
        log: { info() {} },
      },
      ...(generator ? [generator as never] : []),
    );
    const result = await gateway.generate({
      ...base, languageCode: "en", channelId: "@news", settingsSnapshot: SETTINGS,
      featureFlags: { featureFlags: [
        { feature_key: "article_tags", state: "enabled" }, { feature_key: "editorial_enrichment", state },
      ] },
    } as never);
    return { asked, result };
  };
  // Also with the pass switched on for the channel: it is the gateway's own.
  for (const state of ["off", "enabled"]) {
    const typed = await generate(state);
    assert.deepEqual(typed, await generate(state, legacyGenerateDraft as unknown as Generate));
    assert.deepEqual(typed.asked, ["telegram_news_draft_with_tags"]);
    assert.match(typed.result.draft.body, /#Science #WorldNews$/);
  }
});

test("a too long answer is handed back with tagging on and with tagging off", async () => {
  const value = answer({ telegramText: "One. Two. Three. Four. Five. Six. Seven.", topicTags: [] });
  handedBack.clear();
  await same(base, [{ value }, { value: answer() }]);
  await same({ ...base, articleTagging: { state: "enabled", catalog: CATALOG } }, [{ value }, { value: answer() }]);
  assert.deepEqual([...handedBack].sort(), [false, true]);
});
