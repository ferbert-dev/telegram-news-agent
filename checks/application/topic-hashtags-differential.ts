import assert from "node:assert/strict";
import test from "node:test";

import * as legacy from "../../src/article-tags.js";
import * as typed from "../../src/editorial/topic-hashtags.js";

/**
 * Runs the hashtag line of the frozen `src/article-tags.js` beside its typed
 * version: same line, same place in the text, same refusal with the same words.
 * The draft gateway removes the line legacy wrote by rendering it again, so a
 * difference here would leave the old line inside a published post.
 */
const SCIENCE = {
  code: "science",
  label: "Science",
  // Expected fallbacks are not listed first, or "first value" would hide a lost one.
  hashtag: { uk: "#Наука", de: "#Wissenschaft", en: "#Science" },
};
const WORLD = {
  code: "world_news", label: "World news", hashtag: "#WorldNews", description: "Major events",
};
const NATURE = { code: "nature", label: "Nature", hashtags: { uk: "#Природа" } };
const TWIN = { code: "science-2", label: "Same hashtag", hashtag: "#SCIENCE" };
const CATALOG = [SCIENCE, WORLD, NATURE, TWIN];

type Outcome = { value: unknown } | { error: string };

function outcome(run: () => unknown): Outcome {
  try {
    return { value: run() };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

function same(text: unknown, assignments: unknown, tagging: unknown, options?: unknown): Outcome {
  const tail = options === undefined ? [] : [options];
  const label = JSON.stringify({ text, assignments, tagging, options });
  const rendered = [assignments, tagging, ...tail] as never[];
  assert.deepEqual(
    outcome(() => (typed.renderTopicHashtags as (...a: never[]) => unknown)(...rendered)),
    outcome(() => (legacy.renderTopicHashtags as (...a: never[]) => unknown)(...rendered)),
    label,
  );
  const appended = [text, ...rendered] as never[];
  const actual = outcome(() => (typed.appendTopicHashtags as (...a: never[]) => unknown)(...appended));
  assert.deepEqual(
    actual,
    outcome(() => (legacy.appendTopicHashtags as (...a: never[]) => unknown)(...appended)),
    label,
  );
  return actual;
}

test("every choice and order of topics gives the legacy line", () => {
  const codes = CATALOG.map(({ code }) => code);
  const confidences = [0, 0.59, 0.6, 0.8, 1];
  const optionSets = [
    undefined, {}, { languageCode: "uk" }, { languageCode: "de" }, { languageCode: "ru" },
    { languageCode: "en", confidenceThreshold: 0 }, { confidenceThreshold: 1 },
  ];
  const sets: Array<Array<{ code: string; confidence: number }>> = [[]];
  const grow = (chosen: Array<{ code: string; confidence: number }>) => {
    if (chosen.length === 3) return;
    for (const code of codes) {
      if (chosen.some((item) => item.code === code)) continue;
      for (const confidence of confidences) {
        const next = [...chosen, { code, confidence }];
        sets.push(next);
        grow(next);
      }
    }
  };
  grow([]);
  const lines = new Set<unknown>();
  for (const assignments of sets) {
    for (const options of optionSets) {
      const result = same("Article", assignments, { state: "enabled", catalog: CATALOG }, options);
      assert.ok("value" in result, JSON.stringify(result));
      lines.add(result.value);
    }
  }
  assert.ok(lines.has("Article\n\n#Наука #WorldNews #Природа"));
  assert.ok(lines.has("Article"));
});

test("the line goes to the same place in the text, and only once", () => {
  const assignments = [{ code: "science", confidence: 0.9 }];
  const texts = [
    "", "Article", "Article \n\n", "#Science", "Article\n\n#Science", "Article\n\n#Science\n",
    "Article\n#Science", "Article #Science", "Article\n\nSources:\nhttps://example.com",
    undefined, null, 7,
  ];
  for (const state of ["enabled", "collect", "off"]) {
    for (const text of texts) same(text, assignments, { state, catalog: CATALOG });
  }
});

test("bad input is refused with the same words", () => {
  const good = [{ code: "science", confidence: 0.9 }];
  const long = "x".repeat(65);
  const entry = (over: Record<string, unknown>) => ({
    state: "enabled", catalog: [{ ...SCIENCE, ...over }, WORLD],
  });
  const taggings: unknown[] = [
    undefined, null, {}, { state: null }, { state: " ENABLED ", catalog: CATALOG },
    { state: "Off", catalog: [{ broken: true }] }, { state: "on" }, { state: "enabled" },
    { state: "enabled", catalog: null }, { state: "enabled", catalog: {} },
    { state: "collect", catalog: [null] }, { state: "enabled", catalog: [[]] },
    { state: "enabled", catalog: [SCIENCE, SCIENCE] },
    entry({ enabled: false }), entry({ enabled: 0 }),
    ...[undefined, 1, "", " ", long, "Bad Tag", "a--b", "a\nb", "ｓｃｉｅｎｃｅ", " science "].map((code) => entry({ code })),
    ...[undefined, "", "a\rb", "x".repeat(120), "x".repeat(121)].map((label) => entry({ label })),
    ...[null, 1, "", "x".repeat(500), "x".repeat(501)].map((description) => entry({ description })),
    ...[
      undefined, null, 1, [], {}, "", "Science", "#bad-tag", "#", `#${long}`, " #Science ", "#Ｓcience",
      { fr: "#Science" }, { en: "bad" }, { en: 1 }, { uk: "#Наука", default: "#Any" }, { uk: "#Наука" },
    ].map((hashtag) => entry({ hashtag })),
    entry({ hashtags: "#First" }), entry({ hashtags: null }), entry({ hashtags: {} }),
  ];
  const errors = new Set<string>();
  const note = (result: Outcome) => {
    if ("error" in result) errors.add(result.error);
  };
  for (const tagging of taggings) {
    for (const assignments of [good, [], undefined]) note(same("Article", assignments, tagging));
  }
  const assignmentSets: unknown[] = [
    null, {}, "science", [null], [[]], ["science"], [{}],
    [...good, ...good], [{ code: "invented", confidence: 1 }], [{ code: " science ", confidence: 1 }],
    CATALOG.map(({ code }) => ({ code, confidence: 1 })),
    ...[undefined, null, "1", -0.1, 1.1, Number.NaN, Infinity].map((confidence) => [
      { code: "science", confidence },
    ]),
  ];
  for (const state of ["enabled", "collect", "off"]) {
    for (const assignments of assignmentSets) {
      note(same("Article", assignments, { state, catalog: CATALOG }));
    }
  }
  for (const confidenceThreshold of [-0.1, 1.1, Number.NaN, "0.6", null, undefined]) {
    note(same("Article", good, { state: "off" }, { confidenceThreshold }));
  }
  // Counted so that a check that stops reaching the refusals cannot pass quietly.
  assert.equal(errors.size, 26, [...errors].join("\n"));
});
