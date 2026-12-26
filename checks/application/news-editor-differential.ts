import assert from "node:assert/strict";
import test from "node:test";

import * as legacy from "../../src/editor.js";
import * as typed from "../../src/editorial/news-editor.js";

/**
 * Runs the typed editor configuration beside the frozen `src/editor.js` on the
 * same environment: same value, or the same refusal.
 */
function outcome(read: () => unknown): unknown {
  try {
    const value = read();
    return { value, frozen: Object.isFrozen(value) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

const KEYS = [
  undefined, "", "   ", "anna", "  anna-lee  ", "a", "ab", "9news", "-anna", "Anna",
  "anna_lee", "anna\nlee", "анна", "a".repeat(64), "a".repeat(65), "mikhail-onest",
];
const NAMES = [
  undefined, "", "   ", "Anna Lee", "  Anna Lee  ", "A", "Al", "Anna\nLee", "Anna\rLee",
  "\nAnna\n", "x".repeat(80), "x".repeat(81), "Михаил Онест",
];

test("the typed editor configuration answers exactly as the legacy one", () => {
  let accepted = 0;
  let refused = 0;
  for (const NEWS_EDITOR_KEY of KEYS) {
    for (const NEWS_EDITOR_NAME of NAMES) {
      const env = { NEWS_EDITOR_KEY, NEWS_EDITOR_NAME };
      const expected = outcome(() => legacy.getNewsEditor(env));
      assert.deepEqual(outcome(() => typed.getNewsEditor(env)), expected, JSON.stringify(env));
      if ("error" in (expected as object)) refused += 1;
      else accepted += 1;
    }
  }
  assert.ok(accepted > 0 && refused > 0, "both outcomes must be covered");
});

test("the default editor is the one the frozen draft module recognises", () => {
  assert.deepEqual(typed.DEFAULT_NEWS_EDITOR, legacy.DEFAULT_NEWS_EDITOR);
  assert.ok(Object.isFrozen(typed.DEFAULT_NEWS_EDITOR));
  assert.equal(legacy.getEditorDisplayName(typed.getNewsEditor({}), "de"), "Michail Honest");
});

test("without an argument both read the process environment", (t) => {
  const { NEWS_EDITOR_KEY, NEWS_EDITOR_NAME } = process.env;
  t.after(() => {
    for (const [name, value] of Object.entries({ NEWS_EDITOR_KEY, NEWS_EDITOR_NAME })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.NEWS_EDITOR_KEY = "anna-lee";
  process.env.NEWS_EDITOR_NAME = "Anna Lee";
  assert.deepEqual(typed.getNewsEditor(), { key: "anna-lee", name: "Anna Lee" });
  assert.deepEqual(typed.getNewsEditor(), legacy.getNewsEditor());
});
