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
  ["stops a source block at the paragraph break",
    "Sources:\nhttps://a.test\n\nResults rose 20% — https://b.test",
    "Results rose 20% —"],
  ["drops further links after a gap in the block",
    "Body.\n\nSources:\n\n- Reuters: https://a.test\n\nhttps://b.test\n",
    "Body."],
  ["removes a www link behind a list dash",
    "Body.\n-www.a.test\nThe pre-www.era stays.",
    "Body.\n\nThe pre-www.era stays."],
  ["ends a link at a bracket or a dash",
    "Read (https://a.test)—then vote.",
    "Read—then vote."],
];

for (const [name, input, expected] of cases) {
  test(`linklessProse ${name}`, () => {
    assert.equal(linklessProse(input), expected);
  });
}

const hardening: ReadonlyArray<[name: string, input: string, expected: string]> = [
  ["keeps a dashed sentence right under a source block",
    "Sources:\nhttps://a.test\nOfficials confirmed it — https://b.test",
    "Officials confirmed it —"],
  ["drops numbered links and outlet names without links",
    "Body.\n\nSources:\n1. https://a.test\n- BBC News\nReuters",
    "Body."],
  ["keeps a lowercase word before a colon",
    "Ask the source: https://a.test today.",
    "Ask the source: today."],
  ["removes both links of a one-line source list",
    "Body.\n\nSources: https://a.test, https://b.test",
    "Body."],
];

for (const [name, input, expected] of hardening) {
  test(`linklessProse ${name}`, () => {
    assert.equal(linklessProse(input), expected);
  });
}

const labelled: ReadonlyArray<[name: string, block: string]> = [
  ["a lowercase word in the outlet name", "Джерела:\n- Українська правда: https://a.test/1\n- Reuters: https://b.test/2"],
  ["a domain for a name", "Quellen:\n- tagesschau.de: https://a.test/1\n- Der Spiegel: https://b.test/2"],
  ["a bracketed name", "Sources:\nhttps://a.test/1 (Reuters)\nhttps://b.test/2"],
  ["markdown links", "Sources:\n- [Reuters](https://a.test/1)\n- https://b.test/2"],
  ["a gap between entries", "Sources:\n- Reuters: https://a.test/1\n\n- BBC: https://b.test/2"],
];

for (const [name, block] of labelled) {
  test(`linklessProse drops a source block with ${name}`, () => {
    assert.equal(linklessProse(`Body.\n\n${block}`), "Body.");
  });
}

test("linklessProse keeps a title line that only looks like a name", () => {
  assert.equal(
    linklessProse("Body.\n\nSources:\n\nKyiv Officials Confirm\n\nMore text."),
    "Body.\n\nSources:\n\nKyiv Officials Confirm\n\nMore text.",
  );
});
