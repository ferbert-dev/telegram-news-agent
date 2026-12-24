import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_ENRICHMENT_LIMITS } from "../../src/editorial/enrichment/editorial-enrichment.contracts.js";
import { countSentences } from "../../src/editorial/enrichment/sentence-count.js";

test("the sentence ceiling leaves room for short sentences at full length", () => {
  const { maxWords, maxSentences } = DEFAULT_ENRICHMENT_LIMITS;
  // The prompt asks for about 12 words a sentence. A lower ceiling would
  // reject exactly the articles that follow it.
  assert.ok(maxWords / maxSentences <= 12);
});

test("abbreviations do not end a sentence", () => {
  assert.equal(countSentences("The U.S. and the U.K. agreed at 9 a.m. today. Dr. Lee was there!"), 2);
  assert.equal(countSentences("Prices rose by 2.5 percent. Why? Nobody knows."), 3);
  assert.equal(countSentences(""), 0);
});
