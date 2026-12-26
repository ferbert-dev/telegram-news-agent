import type { TelegramCall } from "./telegram-call.adapter.js";

export type TelegramPollingConfig = { migrateWebhook: boolean };

/** Refuses to start in any mode but polling, the only one this runtime has. */
export function getPollingConfig(env: NodeJS.ProcessEnv = process.env): TelegramPollingConfig {
  const mode = env.TELEGRAM_UPDATE_MODE?.trim().toLowerCase();
  if (mode !== "polling") {
    throw new Error("TELEGRAM_UPDATE_MODE=polling is required");
  }
  return {
    migrateWebhook:
      env.TELEGRAM_POLLING_MIGRATE_WEBHOOK?.trim().toLowerCase() === "true",
  };
}

/**
 * Telegram refuses long polling while a webhook is set. Removing one is allowed
 * only on an explicit setting, and never drops the updates that are waiting.
 */
export async function ensurePollingMode({
  token,
  migrateWebhook,
  callTelegram,
}: {
  token: string;
  migrateWebhook: boolean;
  callTelegram: TelegramCall;
}): Promise<void> {
  const webhook = (await callTelegram(token, "getWebhookInfo", {})) as
    | { url?: string }
    | null
    | undefined;
  if (!webhook?.url) {
    return;
  }
  if (!migrateWebhook) {
    throw new Error(
      "Telegram webhook is configured; set TELEGRAM_POLLING_MIGRATE_WEBHOOK=true for an explicit migration",
    );
  }
  await callTelegram(token, "deleteWebhook", {
    drop_pending_updates: false,
  });
}
