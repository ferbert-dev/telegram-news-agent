import { callTelegram } from "./telegram-bot-api.client.js";

/**
 * The exact call shape every typed Telegram consumer already takes as a
 * constructor parameter (TelegramBotApiGateway, TelegramBotApiOutcomeRenderer,
 * the TelegramLegacy*Gateway classes, TelegramPollingWorker).
 */
export type TelegramCall = (
  token: string,
  method: string,
  body: unknown,
  options?: { signal?: AbortSignal },
) => Promise<unknown>;

/**
 * Narrows the Bot API caller to `TelegramCall`. Deliberately a pass-through:
 * the client already surfaces a non-2xx or `ok:false` response as a
 * `TelegramError` carrying `status`/`errorCode`, which is what makes HTTP 409
 * distinguishable as a typed conflict — the polling worker treats 409 as fatal
 * rather than transient. Wrapping or re-throwing here would erase that contract.
 */
export function createTelegramCallAdapter(
  callTelegramImpl: TelegramCall = callTelegram,
): TelegramCall {
  return (token, method, body, options) =>
    callTelegramImpl(token, method, body, options);
}
