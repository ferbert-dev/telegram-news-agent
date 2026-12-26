import { setTimeout as sleep } from "node:timers/promises";

import { TelegramError } from "./telegram-bot-api.client.js";
import type { TelegramCall } from "./telegram-call.adapter.js";

/**
 * All start-up requests share this budget. The release gate waits 300 s, and up
 * to 70 s of lease acquisition, a 25 s long poll and the health probes still
 * have to fit behind it.
 */
export const STARTUP_BUDGET_MS = 45_000;
const ATTEMPT_TIMEOUT_MS = 10_000;
const FIRST_DELAY_MS = 1_000;
const MAX_DELAY_MS = 8_000;

export type TelegramStartupCallOptions = {
  log?: Pick<Console, "warn">;
  now?: () => number;
  sleepImpl?: (delayMs: number) => Promise<unknown>;
};

/** Telegram answered, and asking again would get the same answer. */
function isFinal(error: unknown): boolean {
  if (!(error instanceof TelegramError)) return false;
  // A 2xx without an error code is an answer that was cut off on the way.
  if (error.errorCode === null && error.status < 300) return false;
  const code = error.errorCode ?? error.status;
  return code !== 429 && code < 500;
}

/** The caller keeps Telegram's wait time only in the description. */
function requestedWaitMs(error: unknown): number {
  if (!(error instanceof TelegramError)) return 0;
  const seconds = /retry after (\d+)/iu.exec(error.message)?.[1];
  return seconds === undefined ? 0 : Number(seconds) * 1_000;
}

/**
 * Repeats a start-up request over a passing fault: the network, a server error
 * or a rate limit. Without it one lost request ends the process, Docker starts
 * it again, and the release gate rolls back a good release because the
 * container has restarted. Only for requests that are safe to repeat; never for
 * sending messages.
 */
export function createStartupTelegramCall(
  call: TelegramCall,
  { log = console, now = Date.now, sleepImpl = sleep }: TelegramStartupCallOptions = {},
): TelegramCall {
  const deadline = now() + STARTUP_BUDGET_MS;
  return async (token, method, body) => {
    for (let attempt = 1; ; attempt += 1) {
      const timeoutMs = Math.max(1, Math.min(ATTEMPT_TIMEOUT_MS, deadline - now()));
      try {
        return await call(token, method, body, { signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        const delayMs = Math.max(
          Math.min(FIRST_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS),
          requestedWaitMs(error),
        );
        if (isFinal(error) || now() + delayMs >= deadline) throw error;
        log.warn(JSON.stringify({
          event: "telegram_startup_retry",
          method,
          attempt,
          delay_ms: delayMs,
        }));
        await sleepImpl(delayMs);
      }
    }
  };
}
