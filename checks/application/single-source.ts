import assert from "node:assert/strict";
import test from "node:test";

import { linklessProse } from "../../src/editorial/single-source.js";

const cases: ReadonlyArray<[name: string, input: string, expected: string]> = [
  ["keeps reporting that follows a source block",
    "Headline\n\nFirst.\nДжерело:\nhttps://a.test/x\n\nConcluding paragraph.",
    "Headline\n\nFirst.\n\nConcluding paragraph."],
  ["drops a labelled source list and stray hashtags",
    "Headline\n\nBody.\n\nSources:\n- Reuters: https://a.test\nhttps://b.test\n\n#tech",
    "Headline\n\nBody."],
  ["removes uppercase and www links",
    "Body HTTPS://A.TEST/x and www.b.test/y here.",
    "Body and here."],
  ["keeps the punctuation around a link",
    "Read https://a.test. Next, see https://b.test, then (https://c.test). End (at https://d.test).",
    "Read. Next, see, then. End (at)."],
  ["takes a link's own parentheses with it",
    "See https://a.test/Foo_(bar). Done.",
    "See. Done."],
  ["leaves the ordinary word source alone",
    "The open source https://a.test project launched.",
    "The open source project launched."],
  ["removes a label with its link",
    "Body. Source: https://a.test\nQuelle https://b.test",
    "Body."],
];

for (const [name, input, expected] of cases) {
  test(`linklessProse ${name}`, () => {
    assert.equal(linklessProse(input), expected);
  });
}
