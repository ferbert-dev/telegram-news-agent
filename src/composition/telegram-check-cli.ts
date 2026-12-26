import { pathToFileURL } from "node:url";

import { callTelegram, getTelegramConfig } from "../telegram/transport/telegram-bot-api.client.js";
import { reportOperatorFailure, writeLine, type OperatorOutput } from "./operator-cli.js";

type Bot = { username?: string };
type Chat = { id: number; title?: string; username?: string };

/**
 * Asks Telegram who the bot is and what the channel is; sends nothing.
 *
 * Unlike the other operator commands it leaves no run record: it has to work
 * on a machine that has a bot token and no database yet.
 */
export async function runTelegramCheck(write: OperatorOutput = writeLine): Promise<void> {
  const { token, channelId } = getTelegramConfig();
  const bot = (await callTelegram(token, "getMe", {})) as Bot;
  const chat = (await callTelegram(token, "getChat", { chat_id: channelId })) as Chat;

  write(`Bot: @${bot.username}`);
  write(`Channel: ${chat.title} (${chat.username ? `@${chat.username}` : chat.id})`);
  write("Telegram configuration is valid.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runTelegramCheck().catch(reportOperatorFailure);
}
