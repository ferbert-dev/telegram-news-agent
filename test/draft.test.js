import test from "node:test";
import assert from "node:assert/strict";
import {
  BASE_TELEGRAM_DRAFT_JSON_SCHEMA,
  generateDraft,
  TELEGRAM_DRAFT_JSON_SCHEMA,
  validateGroundedDraft,
} from "../src/draft.js";

const SOURCE_URL = "https://example.com/primary";
const TELEGRAM_TEXT = `AI agents move forward

A primary source announced a new AI agent.

Why it matters: the release may change research workflows.

Caveat: performance claims come from the developer.

Source:
${SOURCE_URL}`;

function structuredDraft(overrides = {}) {
  const headline = overrides.headline ?? "AI agents move forward";
  return {
    headline,
    telegramText: TELEGRAM_TEXT,
    claims: overrides.claims ?? [
      {
        text: headline,
        sourceUrl: SOURCE_URL,
      },
      {
        text: "A primary source announced a new AI agent.",
        sourceUrl: SOURCE_URL,
      },
    ],
    sourceUrls: [SOURCE_URL],
    caveat: "Performance claims come from the developer.",
    topicTags: [],
    ...overrides,
  };
}

test("validateGroundedDraft accepts only supplied citations", () => {
  assert.equal(
    validateGroundedDraft(structuredDraft(), [
      { url: SOURCE_URL, primary: true },
    ]).headline,
    "AI agents move forward",
  );
  assert.throws(
    () =>
      validateGroundedDraft(
        structuredDraft({
          claims: [{ text: "Unsupported", sourceUrl: "https://other.test/x" }],
        }),
        [{ url: SOURCE_URL, primary: true }],
      ),
    /unsupported source/,
  );
});

test("TelegramDraft structured output requires bounded topic assignments", () => {
  assert.equal(
    BASE_TELEGRAM_DRAFT_JSON_SCHEMA.required.includes("topicTags"),
    false,
  );
  assert.ok(TELEGRAM_DRAFT_JSON_SCHEMA.required.includes("topicTags"));
  assert.equal(
    TELEGRAM_DRAFT_JSON_SCHEMA.properties.topicTags.maxItems,
    3,
  );
  assert.deepEqual(
    TELEGRAM_DRAFT_JSON_SCHEMA.properties.topicTags.items.required,
    ["code", "confidence"],
  );
});

test("validateGroundedDraft deterministically appends validated source URLs", () => {
  const result = validateGroundedDraft(
    structuredDraft({
      telegramText: "AI agents move forward\n\nA grounded summary.",
    }),
    [{ url: SOURCE_URL, primary: true }],
  );

  assert.equal(
    result.telegramText,
    `AI agents move forward\n\nA grounded summary.\n\nSources:\n${SOURCE_URL}`,
  );
});

test("validateGroundedDraft inserts the structured headline as the first article line", () => {
  const result = validateGroundedDraft(
    structuredDraft({
      headline: "The small change that could reshape research",
      telegramText: `A grounded summary explains what changed.\n\nSources:\n${SOURCE_URL}`,
    }),
    [{ url: SOURCE_URL, primary: true }],
  );

  assert.equal(
    result.telegramText,
    `The small change that could reshape research\n\nA grounded summary explains what changed.\n\nSources:\n${SOURCE_URL}`,
  );
});

test("validateGroundedDraft rejects a headline without an exact source-linked claim", () => {
  assert.throws(
    () =>
      validateGroundedDraft(
        structuredDraft({
          headline: "Scientists confirm an unsupported cure",
          claims: [
            {
              text: "A primary source announced a new AI agent.",
              sourceUrl: SOURCE_URL,
            },
          ],
        }),
        [{ url: SOURCE_URL, primary: true }],
      ),
    /headline must be an exact source-linked claim/,
  );
});

test("validateGroundedDraft appends localized source headings", () => {
  const result = validateGroundedDraft(
    structuredDraft({
      headline: "Neue Forschung",
      telegramText: "Neue Forschung\n\nEine belegte Zusammenfassung.",
    }),
    [{ url: SOURCE_URL, primary: true }],
    { languageCode: "de" },
  );

  assert.equal(
    result.telegramText,
    `Neue Forschung\n\nEine belegte Zusammenfassung.\n\nQuellen:\n${SOURCE_URL}`,
  );
});

test("validateGroundedDraft rejects more than five prose sentences", () => {
  assert.throws(
    () =>
      validateGroundedDraft(
        structuredDraft({
          telegramText:
            "One. Two. Three. Four. Five. Six.\n\nSources:\n" + SOURCE_URL,
        }),
        [{ url: SOURCE_URL, primary: true }],
      ),
    /5-sentence limit/,
  );
});

test("validateGroundedDraft does not count an abbreviation as a sentence end", () => {
  const headline = "U.S. and China extend their trade truce";
  const body = [
    "The U.S. and China will keep their truce for six months.",
    "Officials from the U.S. side announced it at 9 a.m. on Thursday.",
    "Dr. Lee says tariffs stay low.",
    "Prices may stay stable.",
    "The full text is not public.",
  ];
  const draft = (sentences) =>
    structuredDraft({
      headline,
      telegramText: `${headline}\n\n${sentences.join(" ")}`,
      claims: [{ text: headline, sourceUrl: SOURCE_URL }],
    });
  const evidence = [{ url: SOURCE_URL }];

  assert.doesNotThrow(() => validateGroundedDraft(draft(body), evidence));
  assert.throws(
    () => validateGroundedDraft(draft([...body, "A sixth one."]), evidence),
    /5-sentence limit/,
  );
});

test("validateGroundedDraft supports the explicit six-sentence editorial limit", () => {
  assert.doesNotThrow(() =>
    validateGroundedDraft(
      structuredDraft({
        telegramText:
          "One. Two. Three. Four. Five. Six.\n\nSources:\n" + SOURCE_URL,
      }),
      [{ url: SOURCE_URL, primary: true }],
      { maxSentences: 6, maxWords: 160 },
    ),
  );
});

test("validateGroundedDraft enforces an explicit editorial word minimum", () => {
  assert.throws(
    () =>
      validateGroundedDraft(
        structuredDraft({
          telegramText: "A short grounded result.\n\nSources:\n" + SOURCE_URL,
        }),
        [{ url: SOURCE_URL, primary: true }],
        { minWords: 90, maxSentences: 6, maxWords: 140 },
      ),
    /90-word editorial minimum/,
  );
});

test("generateDraft stores a review draft and advances article state", async () => {
  const writes = [];
  const client = {
    models: {
      async generateContent(request) {
        assert.equal(request.model, "gemini-2.5-flash");
        assert.match(request.config.systemInstruction, /hook\s+headline/);
        assert.match(
          request.config.systemInstruction,
          /begin telegramText with that exact headline/,
        );
        assert.match(
          request.config.systemInstruction,
          /exact headline as one claims item/,
        );
        return { text: JSON.stringify(structuredDraft()) };
      },
    },
  };
  const repository = {
    async createReviewDraft(draft) {
      writes.push(draft);
      assert.equal(draft.status, "review");
      assert.match(draft.body, /Found and prepared for you by Michail Honest/);
      assert.match(draft.body, /Source:\nhttps:\/\/example\.com\/primary$/);
      return { id: "draft-1", ...draft };
    },
  };
  const result = await generateDraft({
    client,
    model: "gemini-2.5-flash",
    repository,
    article: {
      id: "article-1",
      title: "Primary announcement",
      canonical_url: SOURCE_URL,
      published_at: "2026-06-26T00:00:00Z",
    },
    evidence: [
      {
        url: SOURCE_URL,
        primary: true,
        excerpt: "A primary source announced a new AI agent.",
      },
    ],
    lease: {
      name: "daily",
      ownerId: "00000000-0000-4000-8000-000000000001",
    },
  });

  assert.equal(result.saved.id, "draft-1");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].article_id, "article-1");
  assert.equal(writes[0].lease_name, "daily");
  assert.deepEqual(JSON.parse(writes[0].reviewer_notes).topic_tags, []);
  assert.equal(
    JSON.parse(writes[0].reviewer_notes).article_tagging_state,
    "off",
  );
  assert.equal(
    JSON.parse(writes[0].reviewer_notes).editorial_enrichment.status,
    "disabled",
  );
});

for (const [state, selectedVersion] of [
  ["collect", "baseline"],
  ["enabled", "enriched"],
]) {
  test(`editorial ${state} preserves both drafts and selects ${selectedVersion}`, async () => {
    let calls = 0;
    let stored;
    const enrichedText = `A result that changes the clock

One release puts a familiar research routine under immediate pressure. A primary source announced a new AI agent, moving the idea from a general promise to a tool that researchers can now examine. If the release works as described, it could change how people organize repetitive research tasks and where they spend their attention. The practical stake is less time handling routine steps and more time judging the evidence those steps produce. Performance claims still come from the developer, so independent results are needed before readers can rely on the promised gains.

Sources:
${SOURCE_URL}`;
    const aiProvider = {
      async generateStructured(request) {
        calls += 1;
        if (request.usageOperation === "editorial_enrichment") {
          return {
            value: {
              readerAngle: "The practical result matters more than the announcement.",
              hook:
                "One release puts a familiar research routine under immediate pressure.",
              hookEvidence: {
                sourceUrl: SOURCE_URL,
                evidenceExcerpt:
                  "A primary source announced a new AI agent.",
              },
              causalArc: {
                change: "A primary source announced a new AI agent",
                causeOrEnabler: null,
                consequence:
                  "it could change how people organize repetitive research tasks",
                readerSignificance:
                  "less time handling routine steps and more time judging the evidence those steps produce",
              },
              draft: structuredDraft({
                headline: "A result that changes the clock",
                telegramText: enrichedText,
              }),
              evidenceMap: [
                {
                  claim: "A result that changes the clock",
                  sourceUrl: SOURCE_URL,
                  evidenceExcerpt:
                    "A primary source announced a new AI agent.",
                },
                {
                  claim: "A primary source announced a new AI agent.",
                  sourceUrl: SOURCE_URL,
                  evidenceExcerpt:
                    "A primary source announced a new AI agent.",
                },
              ],
              factRequest: null,
            },
            provider: "openai",
            model: "configured-editor-model",
          };
        }
        return {
          value: structuredDraft(),
          provider: "openai",
          model: "configured-baseline-model",
        };
      },
    };

    const result = await generateDraft({
      aiProvider,
      repository: {
        async createReviewDraft(draft) {
          stored = draft;
          return { id: `draft-${state}`, ...draft };
        },
      },
      article: {
        id: `article-${state}`,
        title: "Primary announcement",
        canonical_url: SOURCE_URL,
      },
      evidence: [
        {
          url: SOURCE_URL,
          primary: true,
          text: "A primary source announced a new AI agent.",
        },
      ],
      editorialEnrichment: { state },
    });

    assert.equal(calls, 2);
    const notes = JSON.parse(stored.reviewer_notes).editorial_enrichment;
    assert.equal(notes.status, "completed");
    assert.equal(notes.selected_version, selectedVersion);
    assert.match(notes.baseline_draft.telegramText, /AI agents move forward/);
    assert.match(notes.enriched_draft.telegramText, /changes the clock/);
    assert.equal(notes.evidence_map[0].sourceUrl, SOURCE_URL);
    if (state === "enabled") {
      assert.match(stored.body, /changes the clock/);
      assert.equal(stored.model, "configured-editor-model");
      assert.match(stored.prompt_version, /editorial-enrichment-v4$/);
    } else {
      assert.match(stored.body, /AI agents move forward/);
      assert.equal(stored.model, "configured-baseline-model");
      assert.doesNotMatch(stored.prompt_version, /editorial-enrichment/);
    }
    assert.equal(result.editorialEnrichment.selectedVersion, selectedVersion);
    assert.equal(notes.quality.reader_angle.length > 0, true);
    assert.equal(notes.quality.retry_attempted, false);
    assert.equal(notes.quality.word_count >= 90, true);
    assert.equal(notes.quality.word_count <= 140, true);
  });
}

test("invalid editorial output falls back to the baseline without blocking review", async () => {
  let stored;
  let calls = 0;
  const result = await generateDraft({
    aiProvider: {
      async generateStructured(request) {
        calls += 1;
        if (request.usageOperation === "editorial_enrichment") {
          return {
            value: {
              readerAngle: "An unsupported angle must be rejected.",
              hook: "A primary source announced a new AI agent.",
              hookEvidence: {
                sourceUrl: SOURCE_URL,
                evidenceExcerpt:
                  "A primary source announced a new AI agent.",
              },
              causalArc: {
                change: "A primary source announced a new AI agent.",
                causeOrEnabler: null,
                consequence: "Why it matters: the release may change research workflows.",
                readerSignificance:
                  "the release may change research workflows",
              },
              draft: structuredDraft({
                claims: [
                  {
                    text: "An invented claim.",
                    sourceUrl: SOURCE_URL,
                  },
                ],
              }),
              evidenceMap: [
                {
                  claim: "An invented claim.",
                  sourceUrl: SOURCE_URL,
                  evidenceExcerpt: "Text absent from the evidence.",
                },
              ],
              factRequest: null,
            },
            provider: "openai",
            model: "configured-editor-model",
          };
        }
        return {
          value: structuredDraft(),
          provider: "openai",
          model: "configured-baseline-model",
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        stored = draft;
        return { id: "draft-fallback", ...draft };
      },
    },
    article: {
      id: "article-fallback",
      title: "Primary announcement",
      canonical_url: SOURCE_URL,
    },
    evidence: [
      {
        url: SOURCE_URL,
        primary: true,
        text: "A primary source announced a new AI agent.",
      },
    ],
    editorialEnrichment: { state: "enabled" },
  });

  assert.equal(calls, 2);
  assert.match(stored.body, /AI agents move forward/);
  assert.equal(result.editorialEnrichment.status, "fallback_to_baseline");
  assert.equal(result.editorialEnrichment.diagnostic, "enrichment_failed");
});

test("generateDraft retries one invalid baseline before saving once", async () => {
  const usageRecords = [];
  const draftWrites = [];
  const traceIds = [];
  let calls = 0;
  const result = await generateDraft({
    aiProvider: {
      async generateStructured(request) {
        calls += 1;
        traceIds.push(request.traceId);
        const usageEvents = [
          {
            provider: "openai",
            providerResponseId: `response-${calls}`,
            operation: request.usageOperation,
            inputTokens: 12,
            outputTokens: 8,
          },
        ];
        if (calls === 1) {
          return {
            value: structuredDraft({
              claims: [
                {
                  text: "Incorrectly grounded claim.",
                  sourceUrl: "https://invalid.example/claim",
                },
              ],
            }),
            provider: "openai",
            model: "gpt-fail",
            usageEvents,
          };
        }
        return {
          value: structuredDraft(),
          provider: "openai",
          model: "gpt-good",
          usageEvents,
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        draftWrites.push(draft);
        return { id: "draft-retry", ...draft };
      },
      async recordAiUsage(event) {
        usageRecords.push(event);
        return { id: `usage-${usageRecords.length}` };
      },
    },
    article: {
      id: "article-retry-success",
      title: "Primary announcement",
      canonical_url: SOURCE_URL,
    },
    evidence: [
      {
        url: SOURCE_URL,
        primary: true,
        text: "A primary source announced a new AI agent.",
      },
    ],
  });

  assert.equal(calls, 2);
  assert.equal(draftWrites.length, 1);
  assert.equal(usageRecords.length, 2);
  assert.equal(usageRecords[0].operation, "editorial_draft");
  assert.equal(usageRecords[1].operation, "editorial_draft");
  assert.match(traceIds[0], /^[0-9a-f-]{36}$/i);
  assert.match(traceIds[1], /^[0-9a-f-]{36}$/i);
  assert.notEqual(traceIds[0], traceIds[1]);
  assert.equal(result.saved.id, "draft-retry");
});

test("generateDraft stops after two invalid baselines without saving", async () => {
  const usageRecords = [];
  const draftWrites = [];
  const traceIds = [];
  let calls = 0;
  const result = generateDraft({
    aiProvider: {
      async generateStructured(request) {
        calls += 1;
        traceIds.push(request.traceId);
        return {
          value: structuredDraft({
            claims: [
              {
                text: "Incorrectly grounded claim.",
                sourceUrl: "https://invalid.example/claim",
              },
            ],
          }),
          provider: "openai",
          model: "gpt-fail",
          usageEvents: [
            {
              provider: "openai",
              providerResponseId: `response-${calls}`,
              operation: request.usageOperation,
              inputTokens: 12,
              outputTokens: 8,
            },
          ],
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        draftWrites.push(draft);
        return { id: "draft-should-not-save", ...draft };
      },
      async recordAiUsage(event) {
        usageRecords.push(event);
        return { id: `usage-${usageRecords.length}` };
      },
    },
    article: {
      id: "article-retry-fail",
      title: "Primary announcement",
      canonical_url: SOURCE_URL,
    },
    evidence: [
      {
        url: SOURCE_URL,
        primary: true,
        text: "A primary source announced a new AI agent.",
      },
    ],
  });

  await assert.rejects(result, (error) => {
    assert.equal(error.code, "draft_validation_failed");
    assert.equal(error.traceId, traceIds[1]);
    assert.match(
      error.traceId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    return true;
  });
  assert.equal(calls, 2);
  assert.equal(draftWrites.length, 0);
  assert.equal(usageRecords.length, 2);
  assert.notEqual(traceIds[0], traceIds[1]);
});

test("tagging off normalizes model assignments without persistence or hashtags", async () => {
  let stored;
  let replaced = false;
  const result = await generateDraft({
    aiProvider: {
      async generateStructured(request) {
        assert.doesNotMatch(request.systemInstruction, /topic tag/i);
        assert.equal(request.input.articleTagging, undefined);
        assert.equal(request.schemaName, "telegram_news_draft");
        assert.equal(request.jsonSchema.required.includes("topicTags"), false);
        return {
          value: structuredDraft({
            topicTags: [{ code: "MODEL INVENTED!", confidence: "certain" }],
          }),
          provider: "openai",
          model: "gpt-test",
        };
      },
    },
    repository: {
      async replaceArticleTopics() {
        replaced = true;
      },
      async createReviewDraft(draft) {
        stored = draft;
        return { id: "draft-off", ...draft };
      },
    },
    article: {
      id: "article-off",
      title: "Primary announcement",
      canonical_url: SOURCE_URL,
    },
    evidence: [{ url: SOURCE_URL, primary: true, text: "Evidence" }],
  });

  assert.equal(replaced, false);
  assert.deepEqual(result.draft.topicTags, []);
  assert.doesNotMatch(stored.body, /#model-invented/i);
  assert.deepEqual(JSON.parse(stored.reviewer_notes).topic_tags, []);
});

test("collect mode stores catalog-only assignments without rendering hashtags", async () => {
  let request;
  let stored;
  const catalog = [
    {
      code: "science",
      label: "Science",
      hashtag: { en: "#Science", de: "#Wissenschaft" },
      description: "Research and discoveries",
    },
    {
      code: "nature",
      label: "Nature",
      hashtag: "#Nature",
    },
  ];
  const result = await generateDraft({
    aiProvider: {
      async generateStructured(value) {
        request = value;
        assert.equal(value.schemaName, "telegram_news_draft_with_tags");
        assert.ok(value.jsonSchema.required.includes("topicTags"));
        return {
          value: structuredDraft({
            topicTags: [
              { code: "science", confidence: 0.94 },
              { code: "nature", confidence: 0.55 },
            ],
          }),
          provider: "openai",
          model: "gpt-tagging",
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        stored = draft;
        return { id: "draft-collect", ...draft };
      },
    },
    article: {
      id: "article-collect",
      title: "Primary announcement",
      canonical_url: SOURCE_URL,
    },
    evidence: [{ url: SOURCE_URL, primary: true, text: "Evidence" }],
    articleTagging: { state: "collect", catalog },
  });

  assert.match(request.systemInstruction, /one primary topic and up to two secondary/);
  assert.deepEqual(request.input.articleTagging.catalog, [
    {
      code: "science",
      label: "Science",
      description: "Research and discoveries",
    },
    { code: "nature", label: "Nature" },
  ]);
  const assignments = [
    { code: "science", confidence: 0.94 },
    { code: "nature", confidence: 0.55 },
  ];
  assert.deepEqual(stored.topic_assignments, assignments);
  assert.equal(stored.topic_assignment_source, "ai");
  assert.equal(stored.topic_assigned_model, "gpt-tagging");
  assert.deepEqual(result.draft.topicTags, assignments);
  assert.doesNotMatch(stored.body, /#Science|#Nature/);
  const notes = JSON.parse(stored.reviewer_notes);
  assert.equal(notes.article_tagging_state, "collect");
  assert.deepEqual(notes.topic_tags, assignments);
});

test("enabled mode appends deterministic localized catalog hashtags at the end", async () => {
  let stored;
  const result = await generateDraft({
    aiProvider: {
      async generateStructured() {
        return {
          value: structuredDraft({
            topicTags: [
              { code: "nature", confidence: 0.59 },
              { code: "world", confidence: 0.8 },
              { code: "science", confidence: 0.95 },
            ],
          }),
          provider: "openai",
          model: "gpt-tagging",
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        stored = draft;
        return { id: "draft-enabled", ...draft };
      },
    },
    article: {
      id: "article-enabled",
      title: "Primary announcement",
      canonical_url: SOURCE_URL,
    },
    evidence: [{ url: SOURCE_URL, primary: true, text: "Evidence" }],
    languageCode: "de",
    articleTagging: {
      state: "enabled",
      catalog: [
        {
          code: "science",
          label: "Science",
          hashtag: { en: "#Science", de: "#Wissenschaft" },
        },
        { code: "world", label: "World", hashtag: "#WorldNews" },
        { code: "nature", label: "Nature", hashtag: "#Nature" },
      ],
    },
  });

  assert.match(
    stored.body,
    /Für Sie gefunden und aufbereitet von Michail Honest\n\nSource:\nhttps:\/\/example\.com\/primary\n\n#Wissenschaft #WorldNews$/,
  );
  assert.doesNotMatch(stored.body, /#Nature/);
  assert.deepEqual(stored.topic_assignments, [
    { code: "nature", confidence: 0.59 },
    { code: "world", confidence: 0.8 },
    { code: "science", confidence: 0.95 },
  ]);
  assert.equal(result.draft.telegramText, stored.body);
});

test("collect mode discards model-created codes without blocking the draft", async () => {
  let stored;
  const result = await generateDraft({
    aiProvider: {
      async generateStructured() {
        return {
          value: structuredDraft({
            topicTags: [{ code: "invented", confidence: 0.9 }],
          }),
          provider: "openai",
          model: "gpt-tagging",
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        stored = draft;
        return { id: "draft-invalid-tag", ...draft };
      },
    },
    article: {
      id: "article-invalid-tag",
      title: "Primary announcement",
      canonical_url: SOURCE_URL,
    },
    evidence: [{ url: SOURCE_URL, primary: true, text: "Evidence" }],
    articleTagging: {
      state: "collect",
      catalog: [
        { code: "science", label: "Science", hashtag: "#Science" },
      ],
    },
  });

  assert.deepEqual(stored.topic_assignments, []);
  assert.equal(stored.topic_assignment_source, "ai");
  assert.equal(stored.topic_assigned_model, "gpt-tagging");
  assert.deepEqual(result.draft.topicTags, []);
  assert.doesNotMatch(stored.body, /invented/i);
  const notes = JSON.parse(stored.reviewer_notes);
  assert.deepEqual(notes.topic_tags, []);
  assert.equal(notes.article_tagging_state, "collect");
  assert.equal(
    notes.topic_tagging_diagnostic,
    "invalid_assignments_discarded",
  );
});

test("generateDraft records the provider and actual fallback model", async () => {
  let stored;
  const result = await generateDraft({
    aiProvider: {
      async generateStructured() {
        return {
          value: structuredDraft(),
          provider: "gemini",
          model: "gemini-2.5-flash",
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        stored = draft;
        return { id: "draft-provider", ...draft };
      },
    },
    article: {
      id: "article-provider",
      title: "Primary announcement",
      canonical_url: SOURCE_URL,
    },
    evidence: [{ url: SOURCE_URL, primary: true, text: "Evidence" }],
  });

  assert.equal(result.provider, "gemini");
  assert.equal(stored.model, "gemini-2.5-flash");
  assert.equal(JSON.parse(stored.reviewer_notes).provider, "gemini");
});

test("generateDraft fails before API use when evidence is not primary", async () => {
  await assert.rejects(
    generateDraft({
      client: {},
      model: "gemini-2.5-flash",
      repository: {},
      article: { id: "article-1" },
      evidence: [{ url: SOURCE_URL, primary: false }],
    }),
    /requires primary-source evidence/,
  );
});

test("generateDraft labels explicitly allowed community evidence as unverified", async () => {
  const repository = {
    async createReviewDraft(draft) {
      return { id: "draft-rumor", ...draft };
    },
  };
  const client = {
    models: {
      async generateContent() {
        return { text: JSON.stringify(structuredDraft()) };
      },
    },
  };
  const result = await generateDraft({
    client,
    model: "gemini-2.5-flash",
    repository,
    article: {
      id: "article-rumor",
      title: "Community rumor",
      canonical_url: SOURCE_URL,
    },
    evidence: [{ url: SOURCE_URL, primary: false, text: "Unconfirmed claim" }],
    allowUnverified: true,
  });

  assert.match(result.saved.body, /^UNVERIFIED TREND/);
  assert.equal(result.saved.prompt_version, "telegram-unverified-trend-v4");
});

test("generateDraft labels extracted web reporting without a rumor prefix", async () => {
  let stored;
  const repository = {
    async createReviewDraft(draft) {
      stored = draft;
      return { id: "draft-web", ...draft };
    },
  };
  const aiProvider = {
    async generateStructured(request) {
      assert.match(request.systemInstruction, /live internet search/);
      return {
        value: structuredDraft(),
        provider: "openai",
        model: "gpt-5.4-2026-03-05",
      };
    },
  };

  const result = await generateDraft({
    aiProvider,
    repository,
    article: {
      id: "article-web",
      title: "Independent report",
      canonical_url: SOURCE_URL,
    },
    evidence: [
      {
        url: SOURCE_URL,
        primary: false,
        verificationStatus: "web_source",
        publisher: "example.com",
        text: "Extracted direct article evidence.",
      },
    ],
    allowUnverified: true,
  });

  assert.doesNotMatch(result.saved.body, /^UNVERIFIED TREND/);
  assert.equal(result.saved.prompt_version, "telegram-web-grounded-v3");
  assert.equal(
    JSON.parse(stored.reviewer_notes).verification_status,
    "web_source",
  );
});

test("generateDraft records blocked-page web search evidence separately", async () => {
  let stored;
  const result = await generateDraft({
    aiProvider: {
      async generateStructured(request) {
        assert.match(request.systemInstruction, /publisher page could not be extracted/);
        return {
          value: structuredDraft(),
          provider: "openai",
          model: "gpt-5.4-2026-03-05",
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        stored = draft;
        return { id: "draft-web-summary", ...draft };
      },
    },
    article: {
      id: "article-web-summary",
      title: "Publisher-blocked report",
      canonical_url: SOURCE_URL,
    },
    evidence: [
      {
        url: SOURCE_URL,
        primary: false,
        verificationStatus: "web_search_summary",
        publisher: "example.com",
        text: "Web-grounded search evidence.",
      },
    ],
    allowUnverified: true,
  });

  assert.doesNotMatch(result.saved.body, /^UNVERIFIED TREND/);
  assert.equal(
    result.saved.prompt_version,
    "telegram-web-search-grounded-v3",
  );
  assert.equal(
    JSON.parse(stored.reviewer_notes).verification_status,
    "web_search_summary",
  );
});

test("generateDraft requests German output without changing grounding rules", async () => {
  let request;
  let stored;
  const germanDraft = structuredDraft({
    headline: "Neue Entdeckung",
    telegramText: `Neue Entdeckung\n\nEine Quelle meldet eine Entdeckung.\n\nQuellen:\n${SOURCE_URL}`,
    claims: [
      {
        text: "Neue Entdeckung",
        sourceUrl: SOURCE_URL,
      },
      {
        text: "Eine Quelle meldet eine Entdeckung.",
        sourceUrl: SOURCE_URL,
      },
    ],
    caveat: "Bisher gibt es nur eine Quelle.",
  });

  await generateDraft({
    aiProvider: {
      async generateStructured(value) {
        request = value;
        return {
          value: germanDraft,
          provider: "openai",
          model: "gpt-5.4-2026-03-05",
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        stored = draft;
        return { id: "draft-de", ...draft };
      },
    },
    article: {
      id: "article-de",
      title: "Discovery",
      canonical_url: SOURCE_URL,
    },
    evidence: [{ url: SOURCE_URL, primary: true, text: "Evidence" }],
    languageCode: "de",
    newsSettings: {
      languageCode: "de",
      topicCodes: ["science"],
      version: 8,
    },
  });

  assert.match(request.systemInstruction, /in German/);
  assert.doesNotMatch(request.systemInstruction, /AI news channel/);
  assert.match(
    stored.body,
    /Für Sie gefunden und aufbereitet von Michail Honest/,
  );
  const notes = JSON.parse(stored.reviewer_notes);
  assert.equal(notes.language_code, "de");
  assert.equal(notes.news_settings.version, 8);
});

test("unverified warning prefix is localized for Ukrainian output", async () => {
  const result = await generateDraft({
    aiProvider: {
      async generateStructured() {
        return {
          value: structuredDraft({
            headline: "Неперевірена новина",
            telegramText: `Неперевірена новина\n\nСпільнота обговорює можливу подію.\n\nДжерела:\n${SOURCE_URL}`,
            claims: [
              {
                text: "Неперевірена новина",
                sourceUrl: SOURCE_URL,
              },
              {
                text: "Спільнота обговорює можливу подію.",
                sourceUrl: SOURCE_URL,
              },
            ],
            caveat: "Немає незалежного підтвердження.",
          }),
          provider: "openai",
          model: "gpt-5.4-2026-03-05",
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        return { id: "draft-uk", ...draft };
      },
    },
    article: {
      id: "article-uk",
      title: "Rumor",
      canonical_url: SOURCE_URL,
    },
    evidence: [
      {
        url: SOURCE_URL,
        primary: false,
        verificationStatus: "unverified_community",
        text: "Community claim",
      },
    ],
    allowUnverified: true,
    languageCode: "uk",
  });

  assert.match(result.saved.body, /^НЕПЕРЕВІРЕНИЙ ТРЕНД/);
  assert.match(result.saved.body, /Знайшов і підготував для вас: Michail Honest/);
});

test("unverified headline prefix stays within the UTF-16 contract for emoji", async () => {
  const headline = "🚀".repeat(55);
  const result = await generateDraft({
    aiProvider: {
      async generateStructured() {
        return {
          value: structuredDraft({
            headline,
            telegramText: `${headline}\n\nA community source discusses a possible event.\n\nSources:\n${SOURCE_URL}`,
            claims: [{ text: headline, sourceUrl: SOURCE_URL }],
          }),
          provider: "openai",
          model: "gpt-5.4-2026-03-05",
        };
      },
    },
    repository: {
      async createReviewDraft(draft) {
        return { id: "draft-emoji-rumor", ...draft };
      },
    },
    article: {
      id: "article-emoji-rumor",
      title: "Emoji rumor",
      canonical_url: SOURCE_URL,
    },
    evidence: [
      {
        url: SOURCE_URL,
        primary: false,
        verificationStatus: "unverified_community",
        text: "Community claim",
      },
    ],
    allowUnverified: true,
  });

  const notes = JSON.parse(result.saved.reviewer_notes);
  assert.equal(notes.headline.length, 120);
  assert.doesNotMatch(notes.headline, /[\uD800-\uDBFF]$/u);
  assert.match(result.saved.body, /^UNVERIFIED TREND:/u);
});
