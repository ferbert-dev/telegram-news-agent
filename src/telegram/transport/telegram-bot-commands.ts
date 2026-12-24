import type { TelegramBotApiCall } from "./telegram-bot-api.gateway.js";

const COMMANDS = [
  { command: "panel", description: "Панель управления ботом" },
  { command: "news", description: "Найти новость сейчас" },
  { command: "settings", description: "Настройки и свои темы" },
  { command: "stats", description: "Расходы на ИИ за сегодня" },
  { command: "status", description: "Состояние базы и сервисов ИИ" },
  { command: "labs", description: "Пробные функции" },
];
const DEADLINE_MS = 10_000;

/** The command menu is a convenience: a failure is logged, never fatal. */
export async function registerBotCommands(
  token: string,
  callTelegram: TelegramBotApiCall,
  log: Pick<Console, "warn"> = console,
): Promise<void> {
  try {
    await callTelegram(token, "setMyCommands", {
      commands: COMMANDS,
      scope: { type: "all_private_chats" },
    }, { signal: AbortSignal.timeout(DEADLINE_MS) });
  } catch {
    log.warn(JSON.stringify({ event: "bot_commands_not_registered" }));
  }
}
