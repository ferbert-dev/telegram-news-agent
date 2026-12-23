import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import pg from "pg";

import { callTelegram } from "../telegram.js";

/**
 * Tells the owner, in the bot's private chat, that a release is live.
 *
 * ops/notify-deployment.sh runs this inside the new container after the
 * deployment gate has passed, with the release notes on stdin. It replaces
 * src/deployment-notification.js for images that carry it.
 */

/** Telegram refuses messages over 4096 characters. */
const MAX_NOTES_LENGTH = 3_000;

export function renderReleaseNotification(version: string, notes: string): string {
  // APP_VERSION is `v2.1.0+v2.1.0` on a release image; the first half is enough.
  const name = version.split("+")[0]!.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40) || "unknown";
  const trimmed = notes.trim();
  const body =
    trimmed.length > MAX_NOTES_LENGTH ? `${trimmed.slice(0, MAX_NOTES_LENGTH)}…` : trimmed;
  return [
    `🚀 Вышла версия ${name}`,
    "🟢 Всё работает: бот, база, Telegram и канал проверены.",
    ...(body ? ["", body] : []),
  ].join("\n");
}

type TelegramCall = (method: string, body: Record<string, unknown>) => Promise<unknown>;

export async function sendReleaseNotification(input: {
  chatIds: readonly string[];
  message: string;
  telegram: TelegramCall;
}): Promise<{ sent: number; skipped: number; failed: number }> {
  const outcome = { sent: 0, skipped: 0, failed: 0 };
  for (const chatId of new Set(input.chatIds)) {
    try {
      const chat = (await input.telegram("getChat", { chat_id: chatId })) as { type?: string };
      // Never into a group or the public channel.
      if (chat?.type !== "private") {
        outcome.skipped += 1;
        continue;
      }
      await input.telegram("sendMessage", { chat_id: chatId, text: input.message });
      outcome.sent += 1;
    } catch {
      outcome.failed += 1;
    }
  }
  return outcome;
}

async function main(): Promise<void> {
  const { DATABASE_URL, TELEGRAM_BOT_TOKEN: token, APP_VERSION: version } = process.env;
  if (!DATABASE_URL || !token || !version) throw new Error("not configured");
  const notes = await text(process.stdin);
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ chat_id: string }>(
      `select distinct review_chat_id::text as chat_id
         from public.news_bot_settings where review_chat_id is not null`,
    );
    const outcome = await sendReleaseNotification({
      chatIds: rows.map((row) => row.chat_id),
      message: renderReleaseNotification(version, notes),
      telegram: (method, body) =>
        // `signal` has no default in the untyped module, so inference omits it.
        callTelegram(token, method, body, {
          signal: AbortSignal.timeout(10_000),
        } as unknown as Parameters<typeof callTelegram>[3]),
    });
    // ops/notify-deployment.sh reads "sent" from this line.
    console.log(JSON.stringify({ event: "deployment_notification", version, ...outcome }));
    if (outcome.sent === 0 && outcome.failed > 0) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error(JSON.stringify({ event: "deployment_notification_failed" }));
    process.exitCode = 1;
  });
}
