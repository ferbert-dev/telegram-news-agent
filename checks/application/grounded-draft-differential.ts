import assert from "node:assert/strict";
import test from "node:test";

import * as legacyContract from "../../src/draft-contract.js";
import * as legacy from "../../src/draft.js";
import { EDITORIAL_ENRICHMENT_PORTS } from "../../src/editorial/enrichment/editorial-enrichment.ports.js";
import {
  validateGroundedDraft,
  type GroundedDraftOptions,
} from "../../src/editorial/enrichment/grounded-draft.js";
import { TelegramDraft } from "../../src/editorial/telegram-draft.schema.js";

/**
 * Runs the draft validator of the frozen `src/draft.js` beside its typed
 * version. It is what refuses an invented source, so both must accept the same
 * drafts, return the same text, and refuse the rest with the same words.
 */
type Outcome = { value: unknown } | { error: string; message: string };

function outcome(run: () => unknown): Outcome {
  try {
    return { value: run() };
  } catch (error) {
    return { error: (error as Error).name, message: (error as Error).message };
  }
}

function same(draft: unknown, evidence: unknown, options?: GroundedDraftOptions): Outcome {
  const before = JSON.stringify([draft, evidence]);
  const actual = outcome(() => validateGroundedDraft(draft, evidence as never, options));
  assert.deepEqual(
    actual,
    outcome(() => legacy.validateGroundedDraft(draft, evidence as never, options as never)),
    JSON.stringify({ draft, evidence, options }),
  );
  assert.equal(JSON.stringify([draft, evidence]), before, "the input was changed");
  return actual;
}

const A = "https://a.example/story";
const B = "https://b.example/story";
const evidence = [{ url: A }, { url: B }];
const words = (count: number) => Array.from({ length: count }, (_, index) => `w${index}`).join(" ");

function draft(changes: Record<string, unknown> = {}) {
  return {
    headline: "Bridge opens",
    telegramText: `Bridge opens\n\nThe bridge opens on Monday.\n\nSources:\n${A}`,
    claims: [{ text: "Bridge opens", sourceUrl: A }],
    sourceUrls: [A],
    caveat: "One source.",
    topicTags: [],
    ...changes,
  };
}

const textOf = (result: Outcome) => {
  assert.ok("value" in result, JSON.stringify(result));
  return (result.value as { telegramText: string }).telegramText;
};
const refusal = (result: Outcome) => {
  assert.ok("message" in result, "the draft was accepted");
  return result.message;
};

test("the editorial pass uses the typed validator", () => {
  assert.equal(EDITORIAL_ENRICHMENT_PORTS.validateDraft, validateGroundedDraft);
});

test("accepted drafts come back with the same text", () => {
  const body = "The bridge opens on Monday.";
  const cases: Array<[string, Record<string, unknown>, string, GroundedDraftOptions?]> = [
    ["complete", {}, draft().telegramText],
    ["headline added", { telegramText: `${body} ${A}` }, `Bridge opens\n\n${body} ${A}`],
    ["spaces around the headline", { telegramText: `  Bridge opens  \r\n${body} ${A} ` }, `Bridge opens\r\n${body} ${A}`],
    ["link added", { telegramText: body }, `Bridge opens\n\n${body}\n\nSources:\n${A}`],
    ["link added, uk", { telegramText: body }, `Bridge opens\n\n${body}\n\nДжерела:\n${A}`, { languageCode: "uk" }],
    ["link added, de", { telegramText: body }, `Bridge opens\n\n${body}\n\nQuellen:\n${A}`, { languageCode: "de" }],
    [
      "link of a claim added after the listed ones",
      { telegramText: body, claims: [{ text: "Other", sourceUrl: B }, { text: "Bridge opens", sourceUrl: A }] },
      `Bridge opens\n\n${body}\n\nSources:\n${A}\n${B}`,
    ],
    ["repeated links listed once", { telegramText: body, sourceUrls: [A, A] }, `Bridge opens\n\n${body}\n\nSources:\n${A}`],
    [
      "headline compared in compatibility form",
      { headline: " ﬁne bridge ", claims: [{ text: "fine bridge", sourceUrl: A }], telegramText: `${body} ${A}` },
      `ﬁne bridge\n\n${body} ${A}`,
    ],
  ];
  for (const [name, changes, expected, options] of cases) {
    assert.equal(textOf(same(draft(changes), evidence, options)), expected, name);
  }
});

test("fields the validator does not check come back unchanged", () => {
  const value = draft({ caveat: " One source. ", topicTags: [{ code: "world-news", confidence: 0.5 }] });
  assert.deepEqual(same(value, evidence), { value });
});

test("refused drafts are refused for the same reason", () => {
  const C = "https://c.example/story";
  const cases: Array<[string, unknown, RegExp, GroundedDraftOptions?, unknown?]> = [
    ["claim from nowhere", draft({ claims: [{ text: "Bridge opens", sourceUrl: C }] }), /^Draft cites unsupported source: https:\/\/c/],
    ["listed link from nowhere", draft({ sourceUrls: [A, C] }), /^Draft lists unsupported source: https:\/\/c/],
    ["no evidence", draft(), /^Draft cites unsupported source/, {}, []],
    ["evidence under another name", draft(), /^Draft cites unsupported source/, {}, [{ sourceUrl: A }]],
    ["headline is no claim", draft({ headline: "Bridge closes" }), /^Draft headline must be an exact/],
    ["headline in other case", draft({ headline: "bridge opens" }), /^Draft headline must be an exact/],
    ["blank headline", draft({ headline: " ", claims: [{ text: " ", sourceUrl: A }] }), /^Draft headline is required/],
    ["unknown language", draft(), /^languageCode must be/, { languageCode: "fr" }],
    ["no draft", null, /invalid_type/],
    ["no topic tags", draft({ topicTags: undefined }), /topicTags/],
    ["blank text", draft({ telegramText: "" }), /telegramText/],
  ];
  for (const [name, value, expected, options, sources = evidence] of cases) {
    assert.match(refusal(same(value, sources, options)), expected, name);
  }
  // Not a refusal, but a caller's mistake; it must not turn into an approval.
  assert.match(refusal(same(draft(), undefined)), /map/);
});

test("each limit holds on both sides", () => {
  const of = (count: number) => draft({ telegramText: `Bridge opens\n\n${words(count)} ${A}` });
  // Two words of headline and one link are counted too.
  for (const [count, accepted] of [[117, true], [118, false]] as const) {
    assert.equal("value" in same(of(count), evidence), accepted, `default maximum, ${count}`);
  }
  assert.ok("value" in same(of(7), evidence, { minWords: 10 }));
  assert.equal(refusal(same(of(6), evidence, { minWords: 10 })), "Draft is below the 10-word editorial minimum");
  assert.ok("value" in same(of(217), evidence, { maxWords: 220 }));
  assert.equal(refusal(same(of(218), evidence, { maxWords: 220 })), "Draft exceeds the 220-word safety limit");

  const sentences = (count: number) => draft({ telegramText: `Bridge opens\n\n${"It is so. ".repeat(count)}` });
  assert.ok("value" in same(sentences(5), evidence));
  assert.equal(refusal(same(sentences(6), evidence)), "Draft exceeds the 5-sentence limit");
  assert.ok("value" in same(sentences(6), evidence, { maxSentences: 6 }));
  // The words after a source heading do not count, however it is written.
  for (const heading of ["Sources", "SOURCE", "Quelle", "джерела"]) {
    const listed = `Bridge opens\n\n${words(100)}\n${heading}:\n${words(100)} ${A}`;
    assert.ok("value" in same(draft({ telegramText: listed }), evidence), heading);
  }
  // A title does not end a sentence, any other short word with a dot does.
  const dotted = (word: string) => draft({ telegramText: `Bridge opens\n\nWe saw ${word}. Lee there.\n${A}` });
  for (const title of ["Mr", "Mrs", "Ms", "Dr", "Prof", "St", "Sen", "Rep", "Gov", "Gen", "Jr", "Sr", "vs", "U.S", "т.д"]) {
    assert.ok("value" in same(dotted(title), evidence, { maxSentences: 1 }), title);
  }
  for (const word of ["No", "Inc", "Ltd", "Co", "etc", "Mt", "mr", "DR", "p", "ст", "xDr"]) {
    assert.equal(refusal(same(dotted(word), evidence, { maxSentences: 1 })), "Draft exceeds the 1-sentence limit", word);
  }
  // Text without a full stop is still one sentence; the source list is none.
  assert.ok("message" in same(of(3), evidence, { maxSentences: 0 }));
  // Reported in this order when several limits are broken.
  assert.match(refusal(same(sentences(60), evidence)), /5-sentence/);

  // The list of links may outgrow its own limit, or the message Telegram's.
  const many = Array.from({ length: 7 }, (_, index) => ({ url: `https://s${index}.example/` }));
  const claims = many.map(({ url }) => ({ text: "Bridge opens", sourceUrl: url }));
  assert.match(refusal(same(draft({ claims, sourceUrls: [many[0]!.url] }), many)), /sourceUrls/);
  const filled = (length: number) => draft({ telegramText: `Bridge opens\n\n${"x".repeat(length)}\n${A}` });
  const overhead = `Bridge opens\n\n\n${A}`.length;
  assert.equal(textOf(same(filled(4096 - overhead), evidence)).length, 4096);
  assert.match(refusal(same(filled(4097 - overhead), evidence)), /telegramText/);
  assert.match(refusal(same(draft({ telegramText: "x".repeat(4096) }), evidence)), /telegramText/);
});

test("both draft schemas accept and refuse the same values", () => {
  const claim = { text: "Bridge opens", sourceUrl: A };
  const tag = { code: "world-news", confidence: 0.5 };
  const list = <T>(item: T, length: number) => Array.from({ length }, () => item);
  const values: Array<[Record<string, unknown>, boolean]> = [
    [{}, true], [{ extra: 1 }, true],
    [{ headline: "x".repeat(120) }, true], [{ headline: "x".repeat(121) }, false], [{ headline: "" }, false],
    [{ telegramText: "x".repeat(4096) }, true], [{ telegramText: "x".repeat(4097) }, false],
    [{ claims: list(claim, 12) }, true], [{ claims: list(claim, 13) }, false], [{ claims: [] }, false],
    [{ claims: [{ ...claim, extra: 1 }] }, true], [{ claims: [{ ...claim, text: "" }] }, false],
    [{ claims: [{ ...claim, sourceUrl: "a.example" }] }, false],
    [{ sourceUrls: list(A, 6) }, true], [{ sourceUrls: list(A, 7) }, false], [{ sourceUrls: [] }, false],
    [{ sourceUrls: ["a.example"] }, false],
    [{ caveat: "x".repeat(500) }, true], [{ caveat: "x".repeat(501) }, false], [{ caveat: "" }, false],
    [{ topicTags: list(tag, 3) }, true], [{ topicTags: list(tag, 4) }, false],
    [{ topicTags: [{ ...tag, extra: 1 }] }, false], [{ topicTags: [{ ...tag, code: "World" }] }, false],
    [{ topicTags: [{ ...tag, code: "" }] }, false],
    [{ topicTags: [{ ...tag, code: "x".repeat(64) }] }, true], [{ topicTags: [{ ...tag, code: "x".repeat(65) }] }, false],
    [{ topicTags: [{ ...tag, confidence: 0 }, { ...tag, confidence: 1 }] }, true],
    [{ topicTags: [{ ...tag, confidence: 1.01 }] }, false], [{ topicTags: [{ ...tag, confidence: -0.01 }] }, false],
  ];
  for (const [changes, accepted] of values) {
    const actual = TelegramDraft.safeParse(draft(changes));
    const expected = legacyContract.TelegramDraft.safeParse(draft(changes));
    const name = JSON.stringify(changes).slice(0, 120);
    assert.equal(actual.success, accepted, name);
    assert.deepEqual(actual.data, expected.data, name);
    assert.deepEqual(actual.error?.issues, expected.error?.issues, name);
  }
});

test("generated drafts in three languages end the same in both versions", () => {
  // A fixed seed: a failure can be run again.
  let state = 308;
  const next = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  const pick = <T>(items: readonly T[]): T => items[next(items.length)]!;
  const urls = [A, B, "https://c.example/?q=1", "https://a.example/story/2"];
  const headlines = ["Bridge opens", " Міст відкрито ", "ﬁne", "fine", "Brücke. Offen!", "U.S. bridge"];
  const pieces = [
    ...headlines, "word", "U.S.", "Dr. Who", "a.m.", "v. 2", "Ends.", "Так!", "Wirklich?!", "3.5", "…", "...", "🙂",
    "\n", "\r\n", "\n\n", "\u00a0", "\u200b", "\nSources:\n", "\n Source:\n", "\nQuelle: \n", "\nДжерела:\n",
    "\nSOURCES:\n", "Sources:", ...urls,
  ];
  const seen = new Map<string, number>();
  for (let round = 0; round < 6000; round += 1) {
    const headline = pick(headlines);
    const known = urls.slice(0, 1 + next(4)).map((url) => ({ url }));
    // One link in twenty may be outside the evidence.
    const link = () => (next(20) === 0 ? pick(urls) : pick(known).url);
    const text = Array.from({ length: next(45) }, () => `${pick(pieces)}${pick([" ", " ", "", "\n"])}`).join("");
    const result = same(
      {
        headline,
        telegramText: next(2) === 0 ? `${headline}\n${text}` : text,
        claims: [
          ...Array.from({ length: next(3) }, () => ({ text: pick(pieces), sourceUrl: link() })),
          { text: next(10) === 0 ? "other" : headline, sourceUrl: link() },
        ],
        sourceUrls: Array.from({ length: 1 + next(3) }, link),
        caveat: "One source.",
        topicTags: [],
      },
      known,
      {
        languageCode: pick(["en", "uk", "de"]),
        ...(next(2) === 0 ? { minWords: next(20), maxWords: 20 + next(60), maxSentences: next(15) } : {}),
      },
    );
    const kind = "value" in result ? "accepted" : result.message.replace(/\d+|https:.*/g, "#").slice(0, 40);
    seen.set(kind, (seen.get(kind) ?? 0) + 1);
  }
  assert.ok((seen.get("accepted") ?? 0) > 500, JSON.stringify([...seen]));
  assert.ok(seen.size >= 7, JSON.stringify([...seen]));
});
