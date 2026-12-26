import assert from "node:assert/strict";
import test from "node:test";

/**
 * The `/labs` screen, legacy against typed, on shared fixtures.
 *
 * `src/telegram/transport/telegram-labs.ts` replaces the frozen
 * `src/telegram-labs.js`. Both sides get the same input here, and the text or
 * the error, the repository calls, the Telegram calls and the result must be
 * equal.
 */

import * as legacy from "../../src/telegram-labs.js";
import type { LegacyPersistenceFacade } from "../../src/persistence/legacy-persistence.facade.js";
import { TelegramLegacyLabsGateway } from "../../src/telegram/transport/telegram-legacy-feature.gateways.js";
import * as typed from "../../src/telegram/transport/telegram-labs.js";

type Row = Record<string, unknown>;
type Screen = {
  parseLabsCallback(data: unknown): unknown;
  renderLabsText(rows: unknown, page?: string): string;
  renderClosedLabsText(rows: unknown): string;
  renderLabsKeyboard(rows: unknown, page?: string): { callback_data: string }[][];
  showLabs(input: unknown): Promise<unknown>;
  handleLabsCallback(callback: unknown, parsed: unknown, dependencies: unknown): Promise<unknown>;
};
const LEGACY = legacy as unknown as Screen;
const TYPED = typed as unknown as Screen;

const TAGS = "article_tags";
const EDITORIAL = "editorial_enrichment";
const STATES = ["off", "collect", "enabled"];
const PAGES = ["home", TAGS, EDITORIAL];

const flag = (feature_key: string, state: unknown, version: unknown): Row => ({
  telegram_channel_id: "@channel", feature_key, state, version, config: {}, updated_by: 5,
});
const both = (tags = "off", editorial = "collect") => [flag(TAGS, tags, 7), flag(EDITORIAL, editorial, 3)];

const ROWS: Record<string, unknown> = {
  ...Object.fromEntries(
    STATES.flatMap((tags) => STATES.map((editorial) => [`${tags} and ${editorial}`, both(tags, editorial)])),
  ),
  "with a third feature": [flag("publication_milestones", "enabled", 2), ...both()],
  "only article tags": [flag(TAGS, "off", 7)],
  "only editorial enrichment": [flag(EDITORIAL, "off", 3)],
  "versions as text": [flag(TAGS, "off", "7"), flag(EDITORIAL, "off", "3")],
  "unknown state": [flag(TAGS, "maybe", 7), flag(EDITORIAL, "off", 3)],
  "version zero": [flag(TAGS, "off", 0), flag(EDITORIAL, "off", 3)],
  "broken version": [flag(TAGS, "off", 7), flag(EDITORIAL, "off", "x")],
  "fraction as version": [flag(TAGS, "off", 1.5), flag(EDITORIAL, "off", 3)],
  "the first of two rows counts": [flag(TAGS, "off", 7), flag(TAGS, "enabled", 8), flag(EDITORIAL, "off", 3)],
  "an empty entry": [null, ...both()],
  none: [],
  "not a list": null,
};

function outcome(run: () => unknown): Row {
  try {
    return { value: run() };
  } catch (error) {
    const { name, message } = error as Error;
    return { name, message };
  }
}

test("texts and keyboards are equal for every page and flag state", () => {
  const errors = new Set<unknown>();
  for (const [name, rows] of Object.entries(ROWS)) {
    const renders: [string, (screen: Screen) => unknown][] = [
      ["closed", (screen) => screen.renderClosedLabsText(rows)],
      ["default page", (screen) => [screen.renderLabsText(rows), screen.renderLabsKeyboard(rows)]],
      ...PAGES.flatMap((page): [string, (screen: Screen) => unknown][] => [
        [`${page} text`, (screen) => screen.renderLabsText(rows, page)],
        [`${page} keyboard`, (screen) => screen.renderLabsKeyboard(rows, page)],
      ]),
    ];
    for (const [part, render] of renders) {
      const expected = outcome(() => render(LEGACY));
      assert.deepEqual(outcome(() => render(TYPED)), expected, `${name}, ${part}`);
      errors.add(expected.message);
    }
  }
  assert.deepEqual([...errors].filter(Boolean).sort(), [
    "Article tags feature flag is unavailable",
    "Editorial enrichment feature flag is unavailable",
    "Labs feature flag is unavailable",
    "Labs feature flags are unavailable",
  ]);
});

test("the button data is read the same way", () => {
  const versions = ["1", "7", "007", "0", "", "-1", "1.5", "9".repeat(15), "9".repeat(16), "9".repeat(70), " 7"];
  const values = ["home", "tags", "edit", "o", "c", "e", "x", "done", "", "TAGS"];
  const data: unknown[] = [
    ...PAGES.flatMap((page) => LEGACY.renderLabsKeyboard(both(), page).flat().map((button) => button.callback_data)),
    ...["v", "s", "x", "q", ""].flatMap((code) =>
      versions.flatMap((version) => [
        ...values.map((value) => `lab:${code}:${value}:${version}`),
        ...values.flatMap((value) => values.map((state) => `lab:${code}:${value}:${state}:${version}`)),
      ])),
    "lab", "lab:", "lab:v", "lab:v:home", "lab:s:edit:e:3:4", "LAB:v:home:7", "labs:v:home:7", " lab:v:home:7", "", null, undefined, 7,
  ];
  let accepted = 0;
  for (const item of data) {
    const expected = LEGACY.parseLabsCallback(item);
    assert.deepEqual(TYPED.parseLabsCallback(item), expected, String(item));
    if (expected) accepted += 1;
  }
  assert.ok(accepted > 30);
});

test("button data that names a built-in property is refused", () => {
  // The intended difference: the old parser looked codes up in a plain object,
  // so "constructor" gave it a function as the state or the page.
  for (const data of ["lab:s:constructor:7", "lab:v:toString:7", "lab:s:edit:valueOf:3", "lab:s:constructor:e:3"]) {
    assert.notEqual(LEGACY.parseLabsCallback(data), null);
    assert.equal(TYPED.parseLabsCallback(data), null);
  }
});

const CALLBACK = { id: "cb", from: { id: 5 }, message: { message_id: 7, chat: { id: 9, type: "private" } } };

type Scenario = {
  /** The name of the step that throws, and what it throws. */
  fail?: string;
  error?: unknown;
  rows?: unknown;
  settings?: unknown;
  /** The update finds another version than the one the screen showed. */
  lost?: boolean;
  callback?: unknown;
  /** Button data, read by the parser of the side under test. */
  data?: string;
};

function rig(scenario: Scenario) {
  const calls: unknown[] = [];
  const rows = "rows" in scenario ? scenario.rows : both();
  const step = (name: string, args: unknown[]) => {
    calls.push([name, ...structuredClone(args)]);
    if (scenario.fail === name) throw "error" in scenario ? scenario.error : new Error(`${name} failed`);
  };
  return {
    calls,
    dependencies: {
      token: "token",
      channelId: "@channel",
      chatId: 9,
      userId: 5,
      repository: {
        async getNewsSettings(...args: unknown[]) {
          step("settings", args);
          return "settings" in scenario ? scenario.settings : { version: 1 };
        },
        async getOrCreateNewsSettings(...args: unknown[]) { step("create settings", args); return {}; },
        async getOrCreateNewsFeatureFlags(...args: unknown[]) { step("create flags", args); return rows; },
        async getNewsFeatureFlags(...args: unknown[]) { step("flags", args); return rows; },
        async updateNewsFeatureFlag(input: Row) {
          step("update", [input]);
          return scenario.lost
            ? null
            : flag(String(input.featureKey), input.state, Number(input.expectedVersion) + 1);
        },
      },
      callTelegram: async (token: string, method: string, payload: Row) => {
        step(method, [token, payload]);
        return { message_id: 77 };
      },
    },
  };
}

const settled = (run: Promise<unknown>) =>
  run.then((value) => ({ value }), (error: Error | null) => ({ name: error?.name, message: error?.message }));

test("opening the screen makes the same calls, also when one fails", async () => {
  const run = async (screen: Screen, scenario: Scenario) => {
    const { calls, dependencies } = rig(scenario);
    return { result: await settled(screen.showLabs(dependencies)), calls };
  };
  const scenarios: Scenario[] = [
    {}, { settings: null },
    ...Object.values(ROWS).map((rows) => ({ rows })),
    { fail: "settings" }, { fail: "create settings", settings: null }, { fail: "create flags" }, { fail: "sendMessage" },
  ];
  for (const scenario of scenarios) {
    const expected = await run(LEGACY, scenario);
    assert.deepEqual(await run(TYPED, scenario), expected, JSON.stringify(scenario));
    assert.ok(expected.calls.length > 0);
  }
});

test("each button makes the same calls, also when it is stale or a call fails", async () => {
  const run = async (screen: Screen, scenario: Scenario) => {
    const { calls, dependencies } = rig(scenario);
    const parsed = scenario.data === undefined ? null : screen.parseLabsCallback(scenario.data);
    const callback = "callback" in scenario ? scenario.callback : CALLBACK;
    return { result: await settled(screen.handleLabsCallback(callback, parsed, dependencies)), calls };
  };
  const buttons = PAGES.flatMap((page) =>
    LEGACY.renderLabsKeyboard(both(), page).flat().map((button) => button.callback_data));
  const unchanged = new Error("Bad Request: message is not modified");
  const scenarios: Scenario[] = [
    { data: undefined },
    ...buttons.flatMap((data): Scenario[] => [
      { data },
      { data, lost: true },
      { data, rows: [flag(TAGS, "off", 8), flag(EDITORIAL, "off", 4)] },
      ...Object.values(ROWS).map((rows) => ({ data, rows })),
      ...["flags", "update", "editMessageText", "answerCallbackQuery"].map((fail) => ({ data, fail })),
      { data, fail: "editMessageText", error: unchanged },
      { data, fail: "editMessageText", error: null },
      { data, callback: { id: "cb" } },
      { data, callback: { ...CALLBACK, message: { message_id: 7 } } },
      { data, callback: { ...CALLBACK, message: { chat: { id: 9 } } } },
    ]),
  ];
  const seen: unknown[] = [];
  for (const scenario of scenarios) {
    const expected = await run(LEGACY, scenario);
    assert.deepEqual(await run(TYPED, scenario), expected, JSON.stringify(scenario));
    seen.push(expected);
  }
  // The fixtures must reach each branch, or equal outcomes prove little.
  const all = JSON.stringify(seen);
  for (const expected of [
    /malformed Labs callback/, /no matching feature row/, /stale Labs callback version/, /lost its version fence/,
    /Closed Labs/, /Opened Labs page home/, /Opened Labs page editorial_enrichment/,
    /Changed article_tags Labs state to enabled/, /Changed editorial_enrichment Labs state to off/,
  ]) {
    assert.match(all, expected);
  }
});

// The gateway casts its repository, so a mismatch with the real one would
// compile silently there. It fails `npm run typecheck` here instead.
type Fits<Real, Port> = Real extends Port ? true : false;
const repositoryFits: Fits<LegacyPersistenceFacade, typed.LabsRepository> = true;

test("the /labs gateway opens the real screen and switches a real feature", async () => {
  assert.ok(repositoryFits);
  const { calls, dependencies } = rig({});
  const gateway = new TelegramLegacyLabsGateway(
    "token", "@channel", dependencies.repository, dependencies.callTelegram,
  );
  const base = { updateId: 1, channelId: "@channel", actorId: 5, chatId: 9, chatType: "private" as const };
  const opened = await gateway.execute({ ...base, updateKind: "labs_command", route: { kind: "labs", action: "open" } });
  assert.equal(opened.status, "labs_ready");
  const pressed = await gateway.execute({
    ...base, updateKind: "labs_callback",
    route: {
      kind: "labs", action: "callback",
      payload: { callbackId: "cb", messageId: 7, action: typed.parseLabsCallback("lab:s:edit:e:3") },
    },
  });
  assert.equal(pressed.status, "labs_updated");

  const expected = rig({});
  await LEGACY.showLabs(expected.dependencies);
  await LEGACY.handleLabsCallback(CALLBACK, LEGACY.parseLabsCallback("lab:s:edit:e:3"), expected.dependencies);
  assert.deepEqual(calls, expected.calls);
});
