import {
  type EditorialPublicationGateway,
  type EditorialPublicationReceipt,
  type EditorialPublicationRequest,
  PublicationDeliveryError,
} from "./editorial-application.contracts.js";
import {
  boldArticleTitleEntities,
  TelegramError,
  callTelegram,
  validateMessage,
} from "../telegram/transport/telegram-bot-api.client.js";

type LegacyPublicationDependencies = {
  token: string;
};

type SendMessage = (
  token: string,
  channelId: string,
  text: string,
  disableNotification: boolean,
  signal?: AbortSignal,
  entities?: Array<{ type: string; offset: number; length: number }>,
) => Promise<{
  message_id?: unknown;
  date?: number | null;
}>;

async function defaultSendMessage(
  token: string,
  channelId: string,
  text: string,
  disableNotification: boolean,
  signal?: AbortSignal,
  entities?: Array<{ type: string; offset: number; length: number }>,
) {
  // Preserve the legacy local rejection boundary while sending the exact
  // content that the application classified and atomically claimed.
  validateMessage(text);
  return callTelegram(
    token,
    "sendMessage",
    {
      chat_id: channelId,
      text,
      disable_notification: disableNotification,
      ...(entities?.length ? { entities } : {}),
    },
    signal ? { signal } : undefined,
  ) as Promise<{ message_id?: unknown; date?: number | null }>;
}

/**
 * Only Telegram's own 4xx answer proves that nothing was sent. A cut-off 200, a
 * proxy's error page and a server error are also a `TelegramError`, but the post
 * may be out: calling them rejected would release the draft and send it again.
 */
function isDefiniteRefusal(error: unknown): boolean {
  return error instanceof TelegramError &&
    error.errorCode !== null && error.errorCode >= 400 && error.errorCode < 500;
}

export type LegacyEditorialPublicationGatewayDependencies =
  LegacyPublicationDependencies & {
    sendMessage?: SendMessage;
  };

export class LegacyEditorialPublicationGateway
  implements EditorialPublicationGateway
{
  private readonly sendMessage: SendMessage;
  private readonly dependencies: LegacyEditorialPublicationGatewayDependencies;

  constructor(
    dependencies: LegacyEditorialPublicationGatewayDependencies,
    sendMessage: SendMessage = defaultSendMessage,
  ) {
    this.dependencies = dependencies;
    this.sendMessage = dependencies.sendMessage ?? sendMessage;
  }

  async publish(
    request: EditorialPublicationRequest,
    signal?: AbortSignal,
  ): Promise<EditorialPublicationReceipt> {
    try {
      const sent = await this.sendMessage(
        this.dependencies.token,
        request.channelId,
        request.text,
        request.disableNotification,
        signal,
        boldArticleTitleEntities(request.text),
      );
      const messageId = Number(sent?.message_id);
      if (!Number.isSafeInteger(messageId) || messageId <= 0) {
        throw new Error(
          "Legacy publication gateway returned an invalid Telegram message id",
        );
      }
      return {
        messageId,
        messageDate: typeof sent.date === "number" && Number.isFinite(sent.date)
          ? sent.date
          : null,
      };
    } catch (error) {
      if (isDefiniteRefusal(error)) {
        throw new PublicationDeliveryError(
          "Publication was rejected by Telegram",
          "rejected",
          { cause: error },
        );
      }
      throw error;
    }
  }
}
