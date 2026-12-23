import type { ErrorJournalNotificationPort } from "../operations/operations-application.contracts.js";
import type { ManagementEventsRepositoryPort } from "../operations/operations.interfaces.js";
import type { TelegramCall } from "./transport/telegram-call.adapter.js";

type ChatReader = Pick<ManagementEventsRepositoryPort, "findNotificationChat">;

export function renderErrorJournalNotification(input: {
  source: string;
  code: string;
  time: string;
}): string {
  return [
    "🚨 Новая ошибка",
    `Источник: ${input.source}`,
    `Код: ${input.code}`,
    `Время: ${input.time}`,
  ].join("\n");
}

/** Sends only the deliberately small public-safe summary to a private chat. */
export class TelegramErrorJournalNotificationAdapter
  implements ErrorJournalNotificationPort
{
  constructor(
    private readonly options: {
      token: string;
      channelId: string;
      chats: ChatReader;
      callTelegram: TelegramCall;
      deliveryDeadlineMs?: number;
    },
  ) {}

  async notify(
    input: { source: string; code: string; time: string },
    expired?: AbortSignal,
  ): Promise<boolean> {
    const chatId = await this.options.chats.findNotificationChat(
      this.options.channelId,
    );
    if (!Number.isSafeInteger(chatId) || Number(chatId) <= 0) return false;

    const timeout = AbortSignal.timeout(
      this.options.deliveryDeadlineMs ?? 5_000,
    );
    const signal = expired ? AbortSignal.any([timeout, expired]) : timeout;
    signal.throwIfAborted();
    const chat = (await this.options.callTelegram(
      this.options.token,
      "getChat",
      { chat_id: chatId },
      { signal },
    )) as { type?: unknown };
    if (chat?.type !== "private") return false;
    signal.throwIfAborted();

    await this.options.callTelegram(
      this.options.token,
      "sendMessage",
      {
        chat_id: chatId,
        text: renderErrorJournalNotification(input),
        disable_web_page_preview: true,
      },
      { signal },
    );
    return true;
  }
}
