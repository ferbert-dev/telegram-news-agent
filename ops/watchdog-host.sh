#!/usr/bin/env bash
#
# The watchdog's own clock. cron on the server runs this every 15 minutes, so
# noticing an outage does not depend on GitHub starting a scheduled workflow.
#
# It runs ops/watchdog.sh, which restarts the bot once when that can help, and
# tells the owner in the bot's private chat. The message goes straight to
# Telegram, because the bot may be the thing that is down. GitHub issues stay
# with .github/workflows/watchdog.yml, which also notices a dead server.
#
# To pause it before stopping production on purpose:
#   touch /opt/telegram-news-agent/.watchdog-disabled
set -Eeuo pipefail
umask 077

dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$dir"
docker="${DOCKER:-docker}"
name="${WATCHDOG_CONTAINER:-telegram-news-agent-bot-1}"

# First line: the reason of the open incident. Second line: "sent" once the
# owner has been told. The file exists only while an incident is open, and
# ops/watchdog.sh restarts nothing while it does.
state_file="$dir/.watchdog-state"
chat_file="$dir/.watchdog-chat"

[[ ! -e .watchdog-disabled ]] || { echo "Paused by .watchdog-disabled"; exit 0; }
exec 9> .watchdog-lock
flock -n 9 || { echo "The previous check is still running"; exit 0; }
# A release replaces the container and has its own health gate and rollback.
if pgrep -f "^(/usr/bin/env )?bash .*${dir}/ops/deploy\.sh" >/dev/null; then
  echo "A release is running"; exit 0
fi

# Kept on disk, because it cannot be read once the bot or the database is down.
remember_chat() {
  [[ -z "$(find "$chat_file" -mmin -1440 2>/dev/null)" ]] || return 0
  local chat
  chat="$(timeout 60 "$docker" exec -i "$name" node --input-type=module 2>/dev/null <<'NODE' || true
import pg from "pg";
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 10_000,
  query_timeout: 20_000,
});
await client.connect();
const { rows } = await client.query(
  "select review_chat_id::text as chat from public.news_bot_settings where telegram_channel_id = $1",
  [process.env.TELEGRAM_CHANNEL_ID],
);
await client.end();
console.log(rows[0]?.chat ?? "");
NODE
)"
  # A private chat has a positive id. Never a group or the public channel.
  if [[ "$chat" =~ ^[1-9][0-9]{0,19}$ ]]; then printf '%s\n' "$chat" > "$chat_file"
  else echo "No private chat to report to"; fi
}

tell_owner() {
  local chat token
  chat="$(cat "$chat_file" 2>/dev/null || true)"
  token="$(sed -nE "s/^TELEGRAM_BOT_TOKEN=[\"']?([0-9]+:[A-Za-z0-9_-]+)[\"']?[[:space:]]*\$/\1/p" .env.production | tail -n 1)"
  [[ -n "$chat" && -n "$token" ]] || { echo "Cannot tell the owner: no chat or token"; return 1; }
  # The token goes in on stdin: arguments are visible to every process.
  if printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$token" |
    curl --config - --silent --fail --max-time 20 --output /dev/null \
      --data-urlencode "chat_id=${chat}" --data-urlencode "text=$1"; then
    echo "Owner told"
  else
    echo "Telegram did not accept the message"; return 1
  fi
}

describe() {
  case "$1" in
    container_missing) echo "контейнера бота нет на сервере" ;;
    container_stopped*) echo "бот остановился" ;;
    container_unhealthy*) echo "бот завис" ;;
    container_restarting) echo "бот падает и запускается снова" ;;
    healthcheck_missing) echo "у бота пропала проверка здоровья" ;;
    database_probe_failed) echo "база данных не отвечает" ;;
    publication_unresolved) echo "Telegram не подтвердил публикацию, выпуск новостей на паузе" ;;
    schedule_stuck*) echo "расписание новостей остановилось" ;;
    publishing_stopped) echo "давно не выходили посты" ;;
    *) echo "проверка бота не сработала" ;;
  esac
}

# A failing check is itself an incident, not a silent exit.
output="$(cat ops/lib/watchdog-verdict.sh ops/watchdog.sh | WATCHDOG_ALLOW_RESTART=true bash -s 2>&1 9>&-)" || true
printf '%s\n' "$output"
action=incident reason=watchdog_failed
if [[ "$(tail -n 1 <<<"$output")" =~ ^Verdict\ action=(ok|restarted|incident)\ reason=([a-z_]+)$ ]]; then
  action="${BASH_REMATCH[1]}" reason="${BASH_REMATCH[2]}"
fi

open_reason="" told=""
[[ ! -f "$state_file" ]] || { read -r open_reason || true; read -r told || true; } < "$state_file"

if [[ "$action" == ok ]]; then
  # "starting" is not recovered yet; the next check decides.
  if [[ -n "$open_reason" && "$reason" != starting ]]; then
    # After a restart the owner has already read that the bot is back.
    if [[ "$open_reason" == restarted_* || "$told" != sent ]] || tell_owner "🟢 Бот снова работает."; then
      rm -f "$state_file"
    fi
  fi
  [[ "$reason" == starting ]] || remember_chat
else
  message="🔴 Сбой: $(describe "$reason"). Перезапуск не помог или не поможет, Claude получит задачу на починку."
  # The outcome of a restart does not make it another incident.
  key="${reason%_not_recovered}"; key="${key%_restart_failed}"
  if [[ "$action" == restarted ]]; then
    message="🟡 Был сбой: $(describe "$reason"). Перезапустил, бот снова работает."
    key="restarted_${reason}"
  fi
  if [[ "$open_reason" != "$key" || "$told" != sent ]]; then
    printf '%s\n' "$key" > "$state_file"
    if tell_owner "$message"; then echo sent >> "$state_file"; fi
  fi
fi
date -u +%s > .watchdog-last-run
