import type {
  DailyPublicationCostRow,
  DailyUsageSummaryRow,
  GetDailyUsageDashboardInput,
} from "./usage-persistence.contracts.js";

/**
 * The text of the usage dashboard, for `/stats` and `npm run usage:dashboard`.
 *
 * Typed twin of the frozen `src/telegram-stats.js`; the differential check in
 * `checks/application/usage-dashboard-differential.ts` holds the two equal.
 */

const DEFAULT_TIME_ZONE = "Europe/Madrid";

/** Missing numbers read as zero, so an incomplete dashboard still renders. */
export type UsageDashboardView = {
  summary?: Partial<DailyUsageSummaryRow>;
  posts?: Partial<DailyPublicationCostRow>[];
};

export type UsageDashboardSource = {
  getDailyUsageDashboard(
    input: GetDailyUsageDashboardInput,
  ): Promise<UsageDashboardView>;
};

export type ShowUsageDashboardInput = {
  token: string;
  channelId: string;
  chatId: number;
  repository: UsageDashboardSource;
  callTelegram: (
    token: string,
    method: string,
    payload: Record<string, unknown>,
  ) => Promise<unknown>;
  now?: () => Date;
  timeZone?: string;
};

function numeric(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
}

function tokens(value: unknown): string {
  return new Intl.NumberFormat("en-US").format(numeric(value));
}

function usd(value: unknown): string {
  const number = numeric(value);
  return `$${number.toFixed(number < 0.01 ? 6 : 4)}`;
}

function localTime(value: string | undefined, timeZone: string): string {
  if (!value) return "unknown";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(value));
}

export function renderUsageDashboard(
  dashboard: UsageDashboardView | null | undefined,
  { timeZone = DEFAULT_TIME_ZONE }: { timeZone?: string } = {},
): string {
  const summary = dashboard?.summary ?? {};
  const posts = dashboard?.posts ?? [];
  const requestCount = numeric(summary.request_count);
  const pricedCount = numeric(summary.priced_request_count);
  const lines = [
    "📊 AI usage today",
    `Timezone: ${timeZone}`,
    "",
    `API requests: ${tokens(requestCount)}`,
    `Input tokens: ${tokens(summary.input_tokens)}`,
    `↳ cached input: ${tokens(summary.cached_input_tokens)}`,
    `Output tokens: ${tokens(summary.output_tokens)}`,
    `↳ reasoning: ${tokens(summary.reasoning_tokens)}`,
    `Web searches: ${tokens(summary.web_search_calls)}`,
    `Estimated list cost: ${usd(summary.estimated_cost_usd)}`,
  ];

  if (pricedCount < requestCount) {
    lines.push(`Priced requests: ${tokens(pricedCount)}/${tokens(requestCount)}`);
  }

  const publishedPostCount = numeric(
    summary.published_post_count ?? posts.length,
  );
  lines.push("", `Published posts today: ${tokens(publishedPostCount)}`);
  if (posts.length) {
    if (publishedPostCount > posts.length) {
      lines.push(`Latest ${posts.length} post costs:`);
    }
    for (const post of posts) {
      const tracked = numeric(post.usage_request_count) > 0;
      lines.push(
        `• #${post.telegram_message_id} · ${localTime(post.published_at, timeZone)} · ${post.editor_name} · ${tracked ? usd(post.estimated_cost_usd) : "not tracked"}`,
      );
    }
  } else if (requestCount === 0) {
    lines.push("No API usage has been recorded today.");
  }

  lines.push(
    "",
    "Estimate uses saved standard list prices. Your actual OpenAI bill may be lower because sharing allowances and credits are not reported per response.",
  );
  return lines.join("\n");
}

export async function showUsageDashboard({
  token,
  channelId,
  chatId,
  repository,
  callTelegram,
  now = () => new Date(),
  timeZone = DEFAULT_TIME_ZONE,
}: ShowUsageDashboardInput): Promise<UsageDashboardView> {
  const dashboard = await repository.getDailyUsageDashboard({
    channelId,
    now: now().toISOString(),
    timeZone,
  });
  await callTelegram(token, "sendMessage", {
    chat_id: chatId,
    text: renderUsageDashboard(dashboard, { timeZone }),
  });
  return dashboard;
}
