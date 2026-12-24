import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_ENRICHMENT_LIMITS } from "../../src/editorial/enrichment/editorial-enrichment.contracts.js";

test("the sentence ceiling leaves room for short sentences at full length", () => {
  const { maxWords, maxSentences } = DEFAULT_ENRICHMENT_LIMITS;
  // The prompt asks for about 12 words a sentence. A lower ceiling would
  // reject exactly the articles that follow it.
  assert.ok(maxWords / maxSentences <= 12);
});
