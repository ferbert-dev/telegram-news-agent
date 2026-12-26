import { classifySafeProviderError } from "../../telemetry/ai-provider-attempts.adapters.js";
import {
  recordAiUsageEvents,
  type RecordAiUsageRepository,
} from "../../telemetry/ai-usage.adapters.js";
import type {
  GetDailyUsageDashboardInput,
  ProviderUsageSummaryRow,
} from "../../usage/usage-persistence.contracts.js";
import type { TelegramBotApiCall } from "./telegram-bot-api.gateway.js";

/**
 * The `/status` screen and its one-search Exa test.
 *
 * Typed twin of the frozen `src/telegram-status.js`; the differential check in
 * `checks/application/telegram-status-differential.ts` holds the two equal,
 * except for the name of some provider errors, which it lists.
 * The `/status` command itself is parsed with the other commands, in
 * `telegram-control-update.parser.ts`.
 */

const DEFAULT_TIME_ZONE = "Europe/Madrid";
const EXA_TEST_COOLDOWN_MS = 5 * 60 * 1000;
const EXA_TEST_COOLDOWNS = new Map<string, number>();
const PROVIDERS = [
  ["openai", "OpenAI"],
  ["gemini", "Gemini"],
  ["exa", "Exa"],
] as const;

export type StatusCallbackAction = { action: "test_exa" };

type ProviderUsage = Partial<Omit<ProviderUsageSummaryRow, "last_success_at">> & {
  last_success_at?: string | null;
};

type ProviderAttemptHealth = {
  provider?: string;
  status?: string;
  error_code?: string | null;
  errorCode?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
};

type ExaTestResult =
  | { ok: true; usageRecorded: boolean }
  | { ok: false; errorCode: string };

export type SystemStatusView = {
  dashboard?: { providers?: ProviderUsage[] } | null;
  providerNames?: string[];
  attemptHealth?: ProviderAttemptHealth[];
  appVersion?: string | null;
  testResult?: ExaTestResult | null;
};

export type SystemStatusRepository = Partial<RecordAiUsageRepository> & {
  getDailyUsageDashboard(
    input: GetDailyUsageDashboardInput,
  ): Promise<{ providers?: ProviderUsage[] }>;
  getLatestAiProviderAttemptHealth?(): Promise<unknown[]>;
};

export type ExaConnectionTester = {
  testExaConnection(): Promise<{ usageEvents?: unknown[] }>;
};

type StatusDependencies = {
  token: string;
  channelId: string;
  repository: SystemStatusRepository;
  callTelegram: TelegramBotApiCall;
  providerNames: string[];
  appVersion?: string;
  now?: () => Date;
  timeZone?: string;
};

type StatusCallback = {
  id?: string;
  from?: { id?: number };
  message?: { message_id?: number; chat?: { id?: number } };
};

function numeric(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
}

function localDateTime(value: string | null | undefined, timeZone: string): string {
  if (!value) return "never";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(value));
}

function safeVersion(value: unknown): string {
  return (
    String(value ?? "local")
      .replace(/[^A-Za-z0-9._+-]/g, "")
      .slice(0, 80) || "local"
  );
}

function providerLine({
  name,
  label,
  active,
  usage,
  attempt,
  testResult,
  timeZone,
}: {
  name: string;
  label: string;
  active: boolean;
  usage: ProviderUsage | undefined;
  attempt: ProviderAttemptHealth | undefined;
  testResult: ExaTestResult | null;
  timeZone: string;
}): string {
  if (!active) return `⚪ ${label} · disabled`;
  if (name === "exa" && testResult?.ok === false) {
    return `🔴 ${label} · live test failed (${testResult.errorCode})`;
  }
  if (name === "exa" && testResult?.ok === true) {
    const ledger = testResult.usageRecorded
      ? "usage recorded"
      : "usage record not confirmed";
    return `🟢 ${label} · live search passed · ${ledger}`;
  }
  const calls = numeric(usage?.request_count);
  if (attempt?.status === "failed") {
    return `🔴 ${label} · last attempt failed (${attempt.error_code ?? attempt.errorCode ?? "provider_failed"}) · ${localDateTime(attempt.completed_at ?? attempt.started_at, timeZone)}`;
  }
  if (calls > 0) {
    return `🟢 ${label} · ${calls} call${calls === 1 ? "" : "s"} today · last ${localDateTime(usage?.last_success_at, timeZone)}`;
  }
  if (usage?.last_success_at) {
    return `🟡 ${label} · ready, no calls today · last success ${localDateTime(usage.last_success_at, timeZone)}`;
  }
  return `🟡 ${label} · configured, no successful call recorded`;
}

export function parseStatusCallback(data: unknown): StatusCallbackAction | null {
  return data === "status:test:exa" ? { action: "test_exa" } : null;
}

export function renderSystemStatus(
  {
    dashboard,
    providerNames = [],
    attemptHealth = [],
    appVersion = "local",
    testResult = null,
  }: SystemStatusView,
  { timeZone = DEFAULT_TIME_ZONE }: { timeZone?: string } = {},
): string {
  const active = new Set(providerNames);
  const usageByProvider = new Map(
    (dashboard?.providers ?? []).map((row) => [row.provider, row]),
  );
  const attemptsByProvider = new Map(attemptHealth.map((row) => [row.provider, row]));
  return [
    "🩺 System status",
    `Version: ${safeVersion(appVersion)}`,
    "",
    "🟢 PostgreSQL · connected",
    "🟢 Telegram · private control and polling available",
    "",
    "AI providers",
    ...PROVIDERS.map(([name, label]) =>
      providerLine({
        name,
        label,
        active: active.has(name),
        usage: usageByProvider.get(name),
        attempt: attemptsByProvider.get(name),
        testResult,
        timeZone,
      }),
    ),
    "",
    "Yellow means configured but idle, not broken. Testing Exa consumes exactly one search request.",
  ].join("\n");
}

function statusMarkup(providerNames: string[]) {
  return new Set(providerNames).has("exa")
    ? {
        inline_keyboard: [
          [
            {
              text: "🔎 Test Exa now · 1 search",
              callback_data: "status:test:exa",
            },
          ],
        ],
      }
    : { inline_keyboard: [] };
}

async function loadDashboard(
  repository: SystemStatusRepository,
  channelId: string,
  now: () => Date,
  timeZone: string,
) {
  const usage = await repository.getDailyUsageDashboard({
    channelId,
    now: now().toISOString(),
    timeZone,
  });
  const attemptHealth = repository.getLatestAiProviderAttemptHealth
    ? await repository.getLatestAiProviderAttemptHealth()
    : [];
  return { ...usage, attemptHealth: attemptHealth as ProviderAttemptHealth[] };
}

export async function showSystemStatus({
  token,
  channelId,
  chatId,
  repository,
  callTelegram,
  providerNames,
  appVersion,
  now = () => new Date(),
  timeZone = DEFAULT_TIME_ZONE,
}: StatusDependencies & { chatId: number }) {
  const current = await loadDashboard(repository, channelId, now, timeZone);
  await callTelegram(token, "sendMessage", {
    chat_id: chatId,
    text: renderSystemStatus(
      { dashboard: current, attemptHealth: current.attemptHealth, providerNames, appVersion },
      { timeZone },
    ),
    reply_markup: statusMarkup(providerNames),
  });
  return current;
}

export async function handleStatusCallback(
  callback: StatusCallback,
  parsed: StatusCallbackAction | null,
  {
    token,
    channelId,
    repository,
    callTelegram,
    aiProvider,
    providerNames,
    appVersion,
    now = () => new Date(),
    timeZone = DEFAULT_TIME_ZONE,
    cooldownStore = EXA_TEST_COOLDOWNS,
  }: StatusDependencies & {
    aiProvider: ExaConnectionTester;
    cooldownStore?: Map<string, number>;
  },
): Promise<{ auditResult: string }> {
  if (parsed?.action !== "test_exa") {
    throw new Error("Invalid status callback");
  }
  const chatId = callback?.message?.chat?.id;
  const messageId = callback?.message?.message_id;
  const userId = callback?.from?.id;
  if (chatId == null || messageId == null || userId == null) {
    throw new Error("Status callback is missing its private binding");
  }
  const cooldownKey = `${chatId}:${userId}`;
  const currentTime = now();
  const previous = cooldownStore.get(cooldownKey);
  if (previous && currentTime.valueOf() - previous < EXA_TEST_COOLDOWN_MS) {
    await callTelegram(token, "answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Exa was tested recently. Try again in five minutes.",
      show_alert: true,
    });
    return { auditResult: "Skipped an Exa live test during its cooldown." };
  }
  cooldownStore.set(cooldownKey, currentTime.valueOf());
  await callTelegram(token, "answerCallbackQuery", {
    callback_query_id: callback.id,
    text: "Testing Exa with one search request...",
  });

  let testResult: ExaTestResult;
  try {
    const result = await aiProvider.testExaConnection();
    const recorded = await recordAiUsageEvents(
      repository as RecordAiUsageRepository,
      result.usageEvents as Parameters<typeof recordAiUsageEvents>[1],
      { channelId },
    );
    testResult = {
      ok: true,
      usageRecorded: recorded.length === (result.usageEvents?.length ?? 0),
    };
  } catch (error) {
    testResult = { ok: false, errorCode: classifySafeProviderError(error) ?? "provider_failed" };
  }

  const current = await loadDashboard(repository, channelId, now, timeZone);
  await callTelegram(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: renderSystemStatus(
      { dashboard: current, attemptHealth: current.attemptHealth, providerNames, appVersion, testResult },
      { timeZone },
    ),
    reply_markup: statusMarkup(providerNames),
  });
  return {
    auditResult: testResult.ok
      ? "Completed one explicit Exa live search and refreshed provider status."
      : `Exa live search failed with sanitized code ${testResult.errorCode}.`,
  };
}
