#!/usr/bin/env bash
#
# Puts ops/watchdog-host.sh in the deploy user's crontab, every 15 minutes.
# Safe to repeat: it replaces its own line and leaves every other one alone.
set -Eeuo pipefail

dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
marker="# telegram-news-agent-watchdog"
line="11-59/15 * * * * ${dir}/ops/watchdog-host.sh >${dir}/.watchdog.log 2>&1 ${marker}"

command -v crontab >/dev/null || { echo "cron is not installed on this server" >&2; exit 1; }
# Only "no crontab" means empty. Any other failure must not wipe existing lines.
if ! current="$(LC_ALL=C crontab -l 2>&1)"; then
  [[ "$current" == *"no crontab for"* ]] || { echo "The crontab cannot be read" >&2; exit 1; }
  current=""
fi
others="$(grep -vF "$marker" <<<"$current" || true)"
{ [[ -z "$others" ]] || printf '%s\n' "$others"; printf '%s\n' "$line"; } | crontab -
# The release may have changed the channel: look the owner's chat up again.
[[ ! -e "$dir/.watchdog-chat" ]] || touch -t 200001010000 "$dir/.watchdog-chat"
systemctl is-active --quiet cron || { echo "The cron service is not running" >&2; exit 1; }
echo "Watchdog scheduled on the server every 15 minutes"
