import assert from "node:assert/strict";
import test from "node:test";

import * as legacy from "../../src/editorial-enrichment.js";
import * as typed from "../../src/editorial/enrichment/editorial-similarity.js";
import { LEGACY_EDITORIAL_ENRICHMENT_PORTS } from "../../src/editorial/legacy-editorial-draft.gateway.js";

/**
 * Runs the similarity measure of the frozen `src/editorial-enrichment.js`
 * beside its typed version. The score decides whether a rewritten article is
 * sent back to the model, so it has to be the same number, not a close one.
 */
type Draft = { headline?: unknown; telegramText?: unknown } | null | undefined;

function same(baseline: Draft, candidate: Draft) {
  const actual = typed.measureEditorialSimilarity(baseline, candidate);
  assert.deepEqual(
    actual,
    legacy.measureEditorialSimilarity(baseline as never, candidate as never),
    JSON.stringify({ baseline, candidate }),
  );
  return actual;
}

const text = (telegramText: unknown, headline: unknown = ""): Draft => ({ headline, telegramText });

test("the pass uses the typed measure, with the legacy threshold", () => {
  assert.equal(
    LEGACY_EDITORIAL_ENRICHMENT_PORTS.measureSimilarity,
    typed.measureEditorialSimilarity,
  );
  assert.equal(typed.EDITORIAL_SIMILARITY_THRESHOLD, legacy.EDITORIAL_SIMILARITY_THRESHOLD);
});

test("hand-picked texts score as expected, and as legacy scores them", () => {
  const story = "The town will open the new bridge to all cars on Monday.";
  const cases: Array<[string, Draft, Draft, number]> = [
    ["identical", text(story, "New bridge"), text(story, "New bridge"), 1],
    ["nothing shared", text("one two three"), text("four five six"), 0],
    ["both empty", text(""), text(""), 0],
    ["one empty", text(story), text(""), 0],
    ["missing drafts", null, undefined, 0],
    ["missing fields", {}, text(null, undefined), 0],
    ["one word each", text("bridge"), text("bridge"), 1],
    // One word is its own pair, so it never matches a pair of the longer text.
    ["one word in a longer text", text("bridge"), text("new bridge"), 0.25],
    // Same words, no shared pair: only the vocabulary quarter counts.
    ["words reversed", text("a b c d"), text("d c b a"), 0.25],
    // Pairs [a a, a a] and [a a]: repeats are counted, not collapsed.
    ["repeated words", text("a a a"), text("a a"), 0.75],
    ["case and punctuation", text("New BRIDGE, opens!"), text("new bridge opens"), 1],
    ["links are ignored", text("new bridge https://a.example/x?y=1"), text("new bridge HTTP://b.example/z"), 1],
    ["a link ends at the next space", text("https://a.example/x\nnew bridge"), text("new bridge"), 1],
    ["compatibility forms", text("ﬁne ２０２６ bridge"), text("fine 2026 bridge"), 1],
    ["composed and decomposed letters", text("Київ їде"), text("Київ їде".normalize("NFD")), 1],
    ["non-breaking spaces", text("new\u00a0bridge"), text("new bridge"), 1],
    ["headline and text form one sequence", text("bridge", "new"), text("new bridge"), 1],
    ["numbers as fields", text(2026, 7), text("2026", "7"), 1],
    ["zeros as fields", text(0, 0), text("0", "0"), 1],
    // Digits that no normalization turns into 0 to 9 are still words.
    ["other number characters", text("፩ bridge"), text("፪ bridge"), 0.125],
    ["only symbols", text("!!! 🙂 —"), text("!!! 🙂 —"), 0],
  ];
  for (const [name, baseline, candidate, score] of cases) {
    assert.equal(same(baseline, candidate).score, score, name);
    same(candidate, baseline);
  }
});

test("a score exactly on the threshold is too similar, one just below is not", () => {
  // Found by search over small texts, so that the comparison itself is tested.
  const scores = new Map<number, boolean>();
  for (let length = 2; length <= 60; length += 1) {
    const words = Array.from({ length }, (_, index) => `w${index}`);
    for (let kept = 0; kept <= length; kept += 1) {
      for (const extra of [0, 1, 3]) {
        const other = [
          ...words.slice(0, kept),
          ...Array.from({ length: length - kept + extra }, (_, index) => `x${index}`),
        ];
        const result = same(text(words.join(" ")), text(other.join(" ")));
        scores.set(result.score, result.tooSimilar);
      }
    }
  }
  assert.equal(scores.get(0.68), true, "no generated pair hits the threshold");
  for (const [score, tooSimilar] of scores) assert.equal(tooSimilar, score >= 0.68, String(score));
  assert.ok([...scores.keys()].some((score) => score < 0.68 && score > 0.67));
});

test("generated articles in three languages score the same in both versions", () => {
  // A fixed seed: a failure can be run again.
  let state = 305;
  const next = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  const pieces = [
    "Міст", "міст", "відкриють", "у", "понеділок", "п’ятниця", "п'ятниця", "Straße", "STRASSE",
    "Brücke", "für", "the", "The", "bridge", "U.S.", "3,5", "2026", "①", "½", "İstanbul", "naïve",
    "e\u0301t\u00e9", "—", "«", "»", "🙂", "\n\n", "\u00a0", "\u200b", "\u0000", "Джерела:\n",
    "https://example.com/a", "HTTPS://EXAMPLE.COM/Б", "http://", "(https://example.com/b)", "https:/x",
  ];
  const separators = [" ", " ", " ", "", "\n", "\t", ", "];
  const article = (length: number) => Array.from({ length }, () =>
    `${pieces[next(pieces.length)]}${separators[next(separators.length)]}`);
  const seen = new Set<number>();
  for (let round = 0; round < 3000; round += 1) {
    const original = article(next(40));
    const rewritten = original.map((piece) => (next(4) === 0 ? article(1)[0]! : piece));
    if (next(3) === 0) rewritten.reverse();
    const split = next(5);
    seen.add(same(
      text(original.slice(split).join(""), original.slice(0, split).join("")),
      text(rewritten.slice(split).join(""), rewritten.slice(0, split).join("")),
    ).score);
  }
  assert.ok(seen.size > 500, `only ${seen.size} different scores`);
});
