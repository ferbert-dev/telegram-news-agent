#!/usr/bin/env bash
#
# The watchdog's own clock. systemd on the server runs this every 15 minutes, so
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

setting() { sed -nE "s/^$1=[\"']?($2)[\"']?[[:space:]]*\$/\1/p" .env.production | tail -n 1; }

channel="$(setting TELEGRAM_CHANNEL_ID "[^\"'[:space:]]+")"

# The open incident, so that each is announced once. ops/watchdog.sh moves it to
# .watchdog-recovered when the bot is well again.
state_file="$dir/.watchdog-state"
# What the owner has not been told yet, one line per event. Kept apart from the
# incident: Telegram being down must not change what the watchdog does. One per
# channel, so that a new channel's owner never gets the backlog of the old one.
outbox="$dir/.watchdog-outbox${channel//[^A-Za-z0-9_]/-}"
chat_file="$dir/.watchdog-chat"

# Read less than a day ago, and for this channel.
chat_is_fresh() {
  [[ -n "$(find "$chat_file" -mmin -1440 2>/dev/null)" ]] &&
    [[ "$(cut -d ' ' -f 1 "$chat_file")" == "$channel" ]]
}

# Kept on disk, because it cannot be read once the bot or the database is down.
# "<channel> <chat>": the owner of another channel is never told.
remember_chat() {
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
console.log(`chat=${process.env.TELEGRAM_CHANNEL_ID} ${rows[0]?.chat ?? ""}`);
NODE
)"
  # No answer: the bot or the database is down, so keep what is known.
  [[ "$chat" == chat=* ]] || return 0
  # A private chat has a positive id. Never a group or the public channel.
  if [[ "$chat" =~ ^chat=([^[:space:]]+\ [1-9][0-9]{0,19})$ ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}" > "$chat_file.$$"
    mv -f "$chat_file.$$" "$chat_file"
  else
    echo "No private chat to report to"; rm -f "$chat_file"
  fi
}

tell_owner() {
  local chat_channel="" chat="" token
  read -r chat_channel chat 2>/dev/null < "$chat_file" || true
  [[ -n "$channel" && "$chat_channel" == "$channel" ]] || chat=""
  token="$(setting TELEGRAM_BOT_TOKEN '[0-9]+:[A-Za-z0-9_-]+')"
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

if [[ "${1:-}" == --remember-chat ]]; then remember_chat; exit 0; fi

exec 8>> .watchdog-host-lock
flock -n 8 || { echo "The previous check is still running"; exit 0; }
# Held until the incident is on disk, so that the workflow cannot see a recovery
# in between. ops/watchdog.sh would otherwise take it itself.
exec 9>> .watchdog-lock
flock -w "${WATCHDOG_LOCK_SECONDS:-300}" 9 || { echo "A release or another check is running"; exit 0; }

# A failing check is itself an incident, not a silent exit.
output="$(cat ops/lib/watchdog-verdict.sh ops/watchdog.sh | WATCHDOG_ALLOW_RESTART=true WATCHDOG_LOCK_HELD=true WATCHDOG_HOST_DIR="$dir" bash -s 2>&1 8>&- 9>&-)" || true
printf '%s\n' "$output"
action=incident reason=watchdog_failed
if [[ "$(tail -n 1 <<<"$output")" =~ ^Verdict\ action=(ok|restarted|incident)\ reason=([a-z_]+)$ ]]; then
  action="${BASH_REMATCH[1]}" reason="${BASH_REMATCH[2]}"
fi

open_reason="$(cat "$state_file" 2>/dev/null || true)"
if [[ -e .watchdog-recovered ]]; then
  # The message about a restart already says that the bot is back.
  [[ "$(cat .watchdog-recovered)" == restarted_* ]] || echo "🟢 Бот снова работает." >> "$outbox"
  rm -f .watchdog-recovered
fi
if [[ "$action" != ok ]]; then
  message="🔴 Сбой: $(describe "$reason"). Перезапуск не помог или не поможет, Claude получит задачу на починку."
  # The outcome of a restart does not make it another incident.
  key="${reason%_not_recovered}"; key="${key%_restart_failed}"
  if [[ "$action" == restarted ]]; then
    message="🟡 Был сбой: $(describe "$reason"). Перезапустил, бот снова работает."
    key="restarted_${reason}"
  fi
  if [[ "$open_reason" != "$key" ]]; then
    printf '%s\n' "$message" >> "$outbox"
    printf '%s\n' "$key" > "$state_file"
  fi
fi

exec 9>&-

chat_is_fresh || remember_chat
# Ten lines fit in one message. Only what Telegram accepted is dropped.
while [[ -s "$outbox" ]] && tell_owner "$(head -n 10 "$outbox")"; do
  tail -n +11 "$outbox" > "$outbox.rest"
  mv -f "$outbox.rest" "$outbox"
done
date -u +%s > .watchdog-last-run
