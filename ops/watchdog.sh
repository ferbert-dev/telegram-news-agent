#!/usr/bin/env bash
#
# Looks at the production bot and restarts it when that is a plausible cure.
#
# Runs ON the server. The workflow streams ops/lib/watchdog-verdict.sh and this
# file over ssh in that order, so nothing has to be installed there first and
# the checked-in version is always the one that runs. ops/watchdog-host.sh runs
# the copies that the last release installed.
#
# Output is public (the repository is), so it carries states and codes only:
# no titles, no error messages, no identifiers.
#
# Last line: `Verdict action=<ok|restarted|incident> reason=<code>`.
set -Eeuo pipefail

docker="${DOCKER:-docker}"
name="${WATCHDOG_CONTAINER:-telegram-news-agent-bot-1}"
allow_restart="${WATCHDOG_ALLOW_RESTART:-false}"
confirm_seconds="${WATCHDOG_CONFIRM_SECONDS:-60}"
recover_seconds="${WATCHDOG_RECOVER_SECONDS:-300}"
poll_seconds="${WATCHDOG_POLL_SECONDS:-10}"
# What both callers share on the server: the workflow, and ops/watchdog-host.sh.
host_dir="${WATCHDOG_HOST_DIR:-/opt/telegram-news-agent}"
# Written before a restart, removed once the bot is well. While it exists,
# nobody restarts the bot again.
restarted_file="$host_dir/.watchdog-restarted"

observe_container() {
  W_CONTAINER="$("$docker" ps -aq --filter "name=^/${name}\$")"
  W_STATE=missing W_HEALTH=none W_RESTARTS=0
  [[ -n "$W_CONTAINER" ]] || return 0
  if [[ "$("$docker" inspect --format '{{.State.Running}}' "$W_CONTAINER")" == true ]]; then
    W_STATE=running
  else
    W_STATE=stopped
  fi
  W_HEALTH="$("$docker" inspect --format \
    '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$W_CONTAINER")"
  W_RESTARTS="$("$docker" inspect --format '{{.RestartCount}}' "$W_CONTAINER")"
}

observe() {
  W_DB=failed W_INTERVAL=none W_APPROVAL=manual W_OVERDUE=0 W_STATUS=none W_POST_AGE=none
  observe_container
  if [[ "$W_STATE" == running ]]; then
    local facts
    facts="$(timeout 60 "$docker" exec -i "$W_CONTAINER" node --input-type=module 2>/dev/null <<'NODE' || true
import pg from "pg";
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 10_000,
  query_timeout: 20_000,
});
await client.connect();
const { rows } = await client.query(
  `select s.schedule_interval_minutes as interval, s.approval_policy as approval,
          coalesce(floor(extract(epoch from now() - s.next_run_at) / 60), 0)::int as overdue,
          s.last_run_status as status,
          (select floor(extract(epoch from now() - max(p.published_at)) / 3600)::int
             from public.published_posts p
            where p.telegram_channel_id = s.telegram_channel_id) as post_age
     from public.news_bot_settings s
    where s.telegram_channel_id = $1`,
  [process.env.TELEGRAM_CHANNEL_ID],
);
await client.end();
const row = rows[0];
if (!row) process.exit(1);
console.log(["ok", row.interval ?? "none", row.approval, row.overdue, row.status ?? "none", row.post_age ?? "none"].join(" "));
NODE
)"
    # Only this exact shape is believed; anything else leaves W_DB=failed.
    if [[ "$facts" =~ ^ok\ ([0-9]+|none)\ (automatic|manual)\ (-?[0-9]+)\ ([a-z_]+)\ ([0-9]+|none)$ ]]; then
      W_DB=ok
      W_INTERVAL="${BASH_REMATCH[1]}" W_APPROVAL="${BASH_REMATCH[2]}"
      W_OVERDUE="${BASH_REMATCH[3]}" W_STATUS="${BASH_REMATCH[4]}" W_POST_AGE="${BASH_REMATCH[5]}"
    fi
  fi
  echo "Observed state=${W_STATE} health=${W_HEALTH} restarts=${W_RESTARTS} db=${W_DB} interval_minutes=${W_INTERVAL} approval=${W_APPROVAL} overdue_minutes=${W_OVERDUE} last_run_status=${W_STATUS} last_post_hours=${W_POST_AGE}"
}

finish() {
  # "starting" is not recovered yet.
  if [[ "$1" == ok && "$2" != starting ]]; then
    rm -f "$restarted_file"
    # Whoever sees the recovery closes the server's incident;
    # ops/watchdog-host.sh tells the owner at its next check.
    if [[ -e "$host_dir/.watchdog-state" ]]; then
      mv -f "$host_dir/.watchdog-state" "$host_dir/.watchdog-recovered"
    fi
  fi
  echo "Verdict action=$1 reason=$2"
  exit 0
}

# "starting" is the verdict that opens nothing and closes nothing.
stand_aside() { echo "Standing aside: $1"; finish ok starting; }

paused() { [[ -e "$host_dir/.watchdog-disabled" ]]; }

# The release holds the same lock around ops/deploy.sh, so a check never runs into a release, and
# two checks never restart the bot one after the other.
if [[ -d "$host_dir" && "${WATCHDOG_LOCK_HELD:-false}" != true ]]; then
  exec 9>> "$host_dir/.watchdog-lock"
  flock -w "${WATCHDOG_LOCK_SECONDS:-300}" 9 || stand_aside "a release or another check is running"
fi
! paused || stand_aside "paused by .watchdog-disabled"

last_host_run="$(cat "$host_dir/.watchdog-last-run" 2>/dev/null || true)"
if [[ "$last_host_run" =~ ^[0-9]{1,12}$ ]]; then
  echo "HostCheck minutes_ago=$(( ($(date +%s) - last_host_run) / 60 ))"
else
  echo "HostCheck minutes_ago=never"
fi

observe
read -r action reason <<<"$(watchdog_verdict)"
[[ "$action" != ok ]] || finish ok "$reason"

# Look twice. A release replaces the container, and for a few seconds that is
# indistinguishable from a bot that is gone.
sleep "$confirm_seconds"
observe
read -r action reason <<<"$(watchdog_verdict)"
case "$action" in
  ok|incident) finish "$action" "$reason" ;;
esac

# Once per incident. If the last restart did not cure it, neither will this one.
[[ "$allow_restart" == true && ! -e "$restarted_file" ]] || finish incident "$reason"
! paused || stand_aside "paused by .watchdog-disabled"
if [[ -d "$host_dir" ]]; then : > "$restarted_file"; fi

echo "Restarting the bot: ${reason}"
"$docker" restart --time 45 "$W_CONTAINER" >/dev/null || finish incident "${reason}_restart_failed"

deadline=$(( SECONDS + recover_seconds ))
while (( SECONDS < deadline )); do
  sleep "$poll_seconds"
  observe_container
  if [[ "$W_STATE" == running && "$W_HEALTH" == healthy ]]; then
    finish restarted "$reason"
  fi
done
finish incident "${reason}_not_recovered"
