import type {
  NewsFeatureFlagRow,
  NewsFeatureFlagsPersistence,
  NewsFeatureState,
  NewsSettingsPersistence,
} from "../../settings/settings.contracts.js";
import type { TelegramBotApiCall } from "./telegram-bot-api.gateway.js";

/**
 * The `/labs` screen, where the owner switches experimental features.
 *
 * Typed twin of the frozen `src/telegram-labs.js`; the differential check in
 * `checks/application/telegram-labs-differential.ts` holds the two equal,
 * except for button data that names a built-in object property, which the old
 * parser accepted and this one refuses.
 * The `/labs` command itself is parsed with the other commands, in
 * `telegram-control-update.parser.ts`.
 */

const CALLBACK_PREFIX = "lab";
const CALLBACK_LIMIT_BYTES = 64;
const ARTICLE_TAGS = "article_tags";
const EDITORIAL_ENRICHMENT = "editorial_enrichment";

export type LabsFeatureKey = typeof ARTICLE_TAGS | typeof EDITORIAL_ENRICHMENT;
export type LabsPage = "home" | LabsFeatureKey;

export type LabsCallbackAction =
  | { action: "view"; value: LabsPage; version: number }
  | {
      action: "state";
      value: NewsFeatureState;
      version: number;
      /** Absent for article tags, whose buttons carry no feature code. */
      featureKey?: LabsFeatureKey;
    }
  | { action: "close"; value: "done"; version: number };

export type LabsRepository = Pick<
  NewsSettingsPersistence,
  "getNewsSettings" | "getOrCreateNewsSettings"
> &
  NewsFeatureFlagsPersistence;

type FeatureRows = readonly NewsFeatureFlagRow[];
type InlineButton = { text: string; callback_data: string };

type LabsDependencies = {
  token: string;
  channelId: string;
  userId: number;
  repository: LabsRepository;
  callTelegram: TelegramBotApiCall;
};

type LabsCallback = {
  id?: string;
  message?: { message_id?: number; chat?: { id?: number } };
};

const FEATURES: readonly LabsFeatureKey[] = [ARTICLE_TAGS, EDITORIAL_ENRICHMENT];
const FEATURE_CODES: Record<LabsFeatureKey, string> = {
  [ARTICLE_TAGS]: "tags",
  [EDITORIAL_ENRICHMENT]: "edit",
};
const FEATURE_LABELS: Record<LabsFeatureKey, string> = {
  [ARTICLE_TAGS]: "Article tags",
  [EDITORIAL_ENRICHMENT]: "Editorial enrichment",
};

const STATES: readonly NewsFeatureState[] = ["off", "collect", "enabled"];
const STATE_CODES: Record<NewsFeatureState, string> = {
  off: "o",
  collect: "c",
  enabled: "e",
};
const STATE_LABELS: Record<NewsFeatureState, string> = {
  off: "Off",
  collect: "Collect only",
  enabled: "Enabled",
};

const featureOfCode = (code: string | undefined): LabsFeatureKey | undefined =>
  FEATURES.find((feature) => FEATURE_CODES[feature] === code);
const stateOfCode = (code: string | undefined): NewsFeatureState | undefined =>
  STATES.find((state) => STATE_CODES[state] === code);

function parseVersion(value: string | undefined): number | null {
  if (!/^\d{1,15}$/.test(value ?? "")) return null;
  const version = Number(value);
  return version > 0 ? version : null;
}

export function createLabsCallback({
  action,
  value,
  version,
  ...rest
}: LabsCallbackAction): string {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error("Invalid Labs callback version");
  }
  const parts = [CALLBACK_PREFIX];
  if (action === "view") {
    parts.push("v", value === "home" ? "home" : FEATURE_CODES[value]);
  } else if (action === "state") {
    const featureKey = ("featureKey" in rest && rest.featureKey) || ARTICLE_TAGS;
    parts.push("s");
    if (featureKey !== ARTICLE_TAGS) parts.push(FEATURE_CODES[featureKey]);
    parts.push(STATE_CODES[value]);
  } else {
    parts.push("x", "done");
  }
  return [...parts, version].join(":");
}

export function parseLabsCallback(data: unknown): LabsCallbackAction | null {
  if (
    typeof data !== "string" ||
    !data.startsWith(`${CALLBACK_PREFIX}:`) ||
    Buffer.byteLength(data) > CALLBACK_LIMIT_BYTES
  ) {
    return null;
  }
  const parts = data.split(":");
  if (parts.length !== 4 && parts.length !== 5) return null;
  const version = parseVersion(parts.at(-1));
  if (!version) return null;
  const [, code, rawValue, rawState] = parts;

  if (parts.length === 5) {
    const featureKey = featureOfCode(rawValue);
    const value = stateOfCode(rawState);
    return code === "s" && featureKey && value
      ? { action: "state", value, version, featureKey }
      : null;
  }
  if (code === "v") {
    const value = rawValue === "home" ? "home" : featureOfCode(rawValue);
    return value ? { action: "view", value, version } : null;
  }
  if (code === "s") {
    const value = stateOfCode(rawValue);
    return value ? { action: "state", value, version } : null;
  }
  if (code === "x" && rawValue === "done") {
    return { action: "close", value: "done", version };
  }
  return null;
}

function featureRow(
  rows: FeatureRows,
  featureKey: LabsFeatureKey,
): NewsFeatureFlagRow | null {
  if (!Array.isArray(rows)) return null;
  const row = (rows as FeatureRows).find((item) => item?.feature_key === featureKey);
  if (!row || !STATES.includes(row.state)) return null;
  const version = Number(row.version);
  if (!Number.isSafeInteger(version) || version < 1) return null;
  return { ...row, version };
}

const rowLabel = (row: NewsFeatureFlagRow | null): string =>
  row ? STATE_LABELS[row.state] : "unavailable";

export function renderLabsText(rows: FeatureRows, page: LabsPage = "home"): string {
  if (page === "home") {
    return [
      "Experimental Labs",
      "These features may change while we evaluate them. Changes take effect immediately.",
      "",
      `Article tags: ${rowLabel(featureRow(rows, ARTICLE_TAGS))}`,
      `Editorial enrichment: ${rowLabel(featureRow(rows, EDITORIAL_ENRICHMENT))}`,
      "Story connections: Planned for V2 (not available yet).",
    ].join("\n");
  }
  const feature = featureRow(rows, page);
  if (!feature) {
    throw new Error(`${FEATURE_LABELS[page]} feature flag is unavailable`);
  }
  if (page === EDITORIAL_ENRICHMENT) {
    return [
      "Labs · Editorial enrichment",
      `Current status: ${rowLabel(feature)}`,
      "",
      "Off — keep the grounded baseline and skip the editorial model call.",
      "Collect only — generate and store both versions, but keep the baseline as the review body.",
      "Enabled — generate both versions and use the enriched article as the review body.",
      "",
      "The editor enforces a grounded hook, causal arc, reader significance, and a 90–140 word target. It compares the result with the baseline and may make one additional grounded rewrite when they are too similar.",
      "The step uses full extracted evidence. It may make one narrow fact search only when necessary; searched facts must keep a source link and evidence mapping.",
      "Changes take effect immediately.",
    ].join("\n");
  }
  return [
    "Labs · Article tags",
    `Current status: ${rowLabel(feature)}`,
    "",
    "Off — keep the legacy pipeline without collecting tags.",
    "Collect only — store up to three tag assignments without changing the public draft.",
    "Enabled — also append localized hashtags to new drafts.",
    "",
    "Changes take effect immediately.",
  ].join("\n");
}

export function renderClosedLabsText(rows: FeatureRows): string {
  const articleTags = featureRow(rows, ARTICLE_TAGS);
  const editorial = featureRow(rows, EDITORIAL_ENRICHMENT);
  if (!articleTags || !editorial) {
    throw new Error("Labs feature flags are unavailable");
  }
  return [
    "✅ Labs changes are active",
    `Article tags: ${rowLabel(articleTags)}`,
    `Editorial enrichment: ${rowLabel(editorial)}`,
    "",
    "The Labs menu is closed. Send /labs to open it again.",
  ].join("\n");
}

const button = (text: string, target: LabsCallbackAction): InlineButton => ({
  text,
  callback_data: createLabsCallback(target),
});

export function renderLabsKeyboard(
  rows: FeatureRows,
  page: LabsPage = "home",
): InlineButton[][] {
  const articleTags = featureRow(rows, ARTICLE_TAGS);
  const feature = page === "home" ? articleTags : featureRow(rows, page);
  if (!feature) throw new Error("Labs feature flag is unavailable");
  // Going back and closing are checked against the article tags version.
  const navigationVersion = articleTags?.version ?? feature.version;
  const close = [
    button("Done & close", { action: "close", value: "done", version: navigationVersion }),
  ];
  if (page !== "home") {
    return [
      ...STATES.map((state) => [
        button(`${feature.state === state ? "✅ " : ""}${STATE_LABELS[state]}`, {
          action: "state",
          value: state,
          version: feature.version,
          featureKey: page,
        }),
      ]),
      [button("‹ Back", { action: "view", value: "home", version: navigationVersion })],
      close,
    ];
  }
  const featureButtons = FEATURES.flatMap((featureKey) => {
    const row = featureRow(rows, featureKey);
    if (!row) return [];
    return [
      [
        button(`${FEATURE_LABELS[featureKey]} · ${rowLabel(row)}`, {
          action: "view",
          value: featureKey,
          version: row.version,
        }),
      ],
    ];
  });
  return [...featureButtons, close];
}

async function editLabsMessage({
  token,
  callTelegram,
  chatId,
  messageId,
  rows,
  page,
}: {
  token: string;
  callTelegram: TelegramBotApiCall;
  chatId: number;
  messageId: number;
  rows: FeatureRows;
  page: LabsPage | "closed";
}): Promise<void> {
  try {
    await callTelegram(token, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: page === "closed" ? renderClosedLabsText(rows) : renderLabsText(rows, page),
      reply_markup: {
        inline_keyboard: page === "closed" ? [] : renderLabsKeyboard(rows, page),
      },
    });
  } catch (error) {
    // Pressing the button of the current state changes nothing on the screen.
    const message = (error as Error | null)?.message ?? "";
    if (!/message is not modified/i.test(message)) throw error;
  }
}

export async function showLabs({
  token,
  channelId,
  chatId,
  userId,
  repository,
  callTelegram,
}: LabsDependencies & { chatId: number }): Promise<{
  rows: NewsFeatureFlagRow[];
  messageId: unknown;
}> {
  // Existing settings keep their review chat and owner.
  if (!(await repository.getNewsSettings(channelId))) {
    await repository.getOrCreateNewsSettings({
      channelId,
      reviewChatId: chatId,
      updatedBy: userId,
    });
  }
  const rows = await repository.getOrCreateNewsFeatureFlags({
    channelId,
    updatedBy: userId,
  });
  if (FEATURES.some((featureKey) => !featureRow(rows, featureKey))) {
    throw new Error("Labs feature flags were not initialized");
  }
  const sent = await callTelegram(token, "sendMessage", {
    chat_id: chatId,
    text: renderLabsText(rows),
    reply_markup: { inline_keyboard: renderLabsKeyboard(rows) },
  });
  return { rows, messageId: sent.message_id };
}

export async function handleLabsCallback(
  callback: LabsCallback | null | undefined,
  parsed: LabsCallbackAction | null,
  { token, channelId, userId, repository, callTelegram }: LabsDependencies,
): Promise<{ auditResult: string; feature?: NewsFeatureFlagRow }> {
  const chatId = callback?.message?.chat?.id;
  const messageId = callback?.message?.message_id;
  const answer = async (text: string, showAlert = false): Promise<void> => {
    try {
      await callTelegram(token, "answerCallbackQuery", {
        callback_query_id: callback?.id,
        text,
        show_alert: showAlert,
      });
    } catch {
      // Callback acknowledgements expire quickly and are non-durable. The
      // version-fenced database mutation and message redraw remain authoritative.
    }
  };
  const stale = async (auditResult: string) => {
    await answer("This Labs menu is out of date. Reopen /labs.", true);
    return { auditResult };
  };

  if (!parsed || chatId == null || messageId == null) {
    return stale("Rejected a malformed Labs callback.");
  }
  const rows = await repository.getNewsFeatureFlags(channelId);
  let featureKey: LabsFeatureKey = ARTICLE_TAGS;
  if (parsed.action === "view" && parsed.value !== "home") featureKey = parsed.value;
  if (parsed.action === "state" && parsed.featureKey) featureKey = parsed.featureKey;
  const current = featureRow(rows, featureKey);
  if (!current) {
    return stale("Labs callback had no matching feature row.");
  }
  if (parsed.version !== current.version) {
    return stale("Rejected a stale Labs callback version.");
  }
  const screen = { token, callTelegram, chatId, messageId };

  if (parsed.action === "close") {
    await editLabsMessage({ ...screen, rows, page: "closed" });
    await answer("Labs menu closed. Changes are active.");
    return { auditResult: "Closed Labs with immediate changes active." };
  }
  if (parsed.action === "view") {
    await editLabsMessage({ ...screen, rows, page: parsed.value });
    await answer(
      parsed.value === "home"
        ? "Labs overview."
        : `${FEATURE_LABELS[parsed.value]} opened.`,
    );
    return { auditResult: `Opened Labs page ${parsed.value}.` };
  }

  const updated = await repository.updateNewsFeatureFlag({
    channelId,
    featureKey,
    state: parsed.value,
    updatedBy: userId,
    expectedVersion: parsed.version,
  });
  if (!updated) {
    return stale("Labs feature update lost its version fence.");
  }
  await editLabsMessage({
    ...screen,
    rows: rows.map((row) => (row?.feature_key === featureKey ? updated : row)),
    page: featureKey,
  });
  await answer(
    `${FEATURE_LABELS[featureKey]}: ${STATE_LABELS[updated.state]}. Active now.`,
  );
  return {
    auditResult: `Changed ${featureKey} Labs state to ${updated.state}.`,
    feature: updated,
  };
}
