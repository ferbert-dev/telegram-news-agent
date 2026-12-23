#!/usr/bin/env bash
#
# What the watchdog should do about the production bot, given what it saw.
#
# Pure: reads variables, prints "<action> <reason>", touches nothing. That is
# what lets checks/ops/watchdog.sh drive it into every branch without a server.
#
#   ok       nothing to do
#   restart  a restart is a plausible cure, and is safe to try once
#   incident a restart would not help, or could hide the cause
#
# Inputs:
#   W_STATE     running | stopped | missing
#   W_HEALTH    healthy | starting | unhealthy | none
#   W_RESTARTS  times Docker restarted it by itself since it was last started
#   W_DB        ok | failed
#   W_INTERVAL  schedule interval in minutes, or "none" when paused
#   W_APPROVAL  automatic | manual
#   W_OVERDUE   minutes since next_run_at passed (negative: still ahead)
#   W_STATUS    last_run_status
#   W_POST_AGE  hours since the last published post, or "none"

# A run is claimed when it is due and may take a quarter of an hour, so a
# schedule is only stuck once it is well past that.
WATCHDOG_OVERDUE_MINUTES="${WATCHDOG_OVERDUE_MINUTES:-120}"

watchdog_verdict() {
  case "$W_STATE" in
    missing) echo "incident container_missing"; return ;;
    stopped) echo "restart container_stopped"; return ;;
  esac
  case "$W_HEALTH" in
    healthy) ;;
    starting)
      # Docker resets health to "starting" on every automatic restart, so a bot
      # that keeps crashing looks like one that is only just coming up.
      if (( W_RESTARTS > 0 )); then echo "incident container_restarting"
      else echo "ok starting"; fi
      return ;;
    unhealthy) echo "restart container_unhealthy"; return ;;
    *) echo "incident healthcheck_missing"; return ;;
  esac

  [[ "$W_DB" == ok ]] || { echo "incident database_probe_failed"; return; }

  if [[ "$W_INTERVAL" == none ]]; then
    # The scheduler pauses itself when Telegram's answer to a publication was
    # uncertain. Never cured by a restart: it needs reconciliation, because a
    # blind retry can post twice. Any other pause is the owner's choice.
    if [[ "$W_STATUS" == publication_unresolved ]]; then
      echo "incident publication_unresolved"
    else
      echo "ok schedule_paused"
    fi
    return
  fi

  if (( W_OVERDUE > WATCHDOG_OVERDUE_MINUTES )); then
    echo "restart schedule_stuck"
    return
  fi

  # Under manual approval silence may just mean nobody has pressed Publish.
  if [[ "$W_APPROVAL" == automatic ]]; then
    # Three missed occurrences, and never less than 36 hours: one empty or
    # failed run, or a night of quiet hours, is ordinary.
    local limit=$(( W_INTERVAL * 3 / 60 ))
    (( limit >= 36 )) || limit=36
    if [[ "$W_POST_AGE" == none ]] || (( W_POST_AGE > limit )); then
      echo "incident publishing_stopped"
      return
    fi
  fi
  echo "ok healthy"
}
