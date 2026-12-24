import type {
  TelegramPanelPresentationGateway,
  TelegramPanelView,
} from "../telegram-panel.contracts.js";
import type { TelegramBotApiCall } from "./telegram-bot-api.gateway.js";
import { renderTelegramPanel } from "./telegram-panel.renderer.js";

export class TelegramPanelGateway implements TelegramPanelPresentationGateway {
  constructor(
    private readonly token: string,
    private readonly callTelegram: TelegramBotApiCall,
  ) {}

  async show(input: {
    chatId: number;
    messageId?: number;
    view: TelegramPanelView;
    signal?: AbortSignal;
  }): Promise<void> {
    const { signal } = input;
    signal?.throwIfAborted();
    const message = {
      chat_id: input.chatId,
      ...renderTelegramPanel(input.view),
      link_preview_options: { is_disabled: true },
    };
    if (input.messageId !== undefined) {
      try {
        await this.callTelegram(
          this.token,
          "editMessageText",
          { ...message, message_id: input.messageId },
          { signal },
        );
        return;
      } catch (error) {
        signal?.throwIfAborted();
        const reason = error instanceof Error ? error.message : "";
        if (/message is not modified/i.test(reason)) return;
        // The owner deleted the panel, or it is too old to edit: open a new one.
        if (!/message to edit not found|message can't be edited/i.test(reason)) throw error;
      }
    }
    await this.callTelegram(this.token, "sendMessage", message, { signal });
  }

  async answer(input: {
    callbackId: string;
    text?: string;
    signal?: AbortSignal;
  }): Promise<void> {
    input.signal?.throwIfAborted();
    try {
      await this.callTelegram(
        this.token,
        "answerCallbackQuery",
        {
          callback_query_id: input.callbackId,
          // Telegram's limit for this text is 200 characters.
          ...(input.text ? { text: input.text.slice(0, 200) } : {}),
        },
        { signal: input.signal },
      );
    } catch {
      input.signal?.throwIfAborted();
    }
  }
}
