const TELEGRAM_API_BASE = "https://api.telegram.org";
export const TELEGRAM_MESSAGE_MAX_LENGTH = 4096;

/**
 * There was an answer, and it was not a usable success. It is a definite refusal
 * only with an `errorCode` of 4xx: a cut-off 200 or a proxy's error page has
 * `errorCode` null, and the request may have been carried out. Publishing and
 * polling use `instanceof`, so all typed code must use this one class and never
 * the class of the same name in the frozen `src/telegram.js`.
 */
export class TelegramError extends Error {
  readonly status: number;
  readonly errorCode: number | null;

  constructor(method: string, status: number, errorCode: number | null, description: string) {
    super(`Telegram ${method} failed: ${description}`);
    this.name = "TelegramError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

/** Reads `process.env` itself, so the bot and its channel are process-global. */
export function getTelegramConfig(): { token: string; channelId: string } {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const channelId = process.env.TELEGRAM_CHANNEL_ID?.trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required");
  if (!channelId) throw new Error("TELEGRAM_CHANNEL_ID is required");
  return { token, channelId };
}

type TelegramAnswer = {
  ok?: boolean;
  result?: unknown;
  error_code?: number | null;
  description?: string | null;
} | null;

export async function callTelegram(
  token: string,
  method: string,
  body: unknown,
  { signal, fetchImpl = fetch }: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    // The message must not carry the address: it contains the bot token.
    throw new Error(`Telegram ${method} request failed`, { cause: error });
  }

  const payload = (await response.json().catch(() => null)) as TelegramAnswer;
  if (!response.ok || !payload?.ok) {
    throw new TelegramError(
      method,
      response.status,
      payload?.error_code ?? null,
      payload?.description ?? `HTTP ${response.status}`,
    );
  }
  return payload.result;
}

export function validateMessage(text: unknown): string {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("Message text is required");
  }
  // Telegram's limit is checked before trimming, as it always was.
  if (text.length > TELEGRAM_MESSAGE_MAX_LENGTH) {
    throw new Error(
      `Message exceeds Telegram's ${TELEGRAM_MESSAGE_MAX_LENGTH}-character limit`,
    );
  }
  return text.trim();
}

/** Bold for the first line. Telegram counts UTF-16 units, as `length` does. */
export function boldArticleTitleEntities(
  text: string,
): Array<{ type: "bold"; offset: number; length: number }> {
  const validated = validateMessage(text);
  const lineBreak = validated.indexOf("\n");
  const firstLine = validated
    .slice(0, lineBreak === -1 ? undefined : lineBreak)
    .replace(/\r$/u, "");
  return firstLine ? [{ type: "bold", offset: 0, length: firstLine.length }] : [];
}
