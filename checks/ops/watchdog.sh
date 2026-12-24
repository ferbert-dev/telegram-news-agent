#!/usr/bin/env bash
#
# The production watchdog, driven into every verdict and through a restart
# with a fake docker. It can restart production unattended, so each path that
# leads to a restart -- and each that must not -- is exercised here.
#
set -Eeuo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# shellcheck source=../../ops/lib/watchdog-verdict.sh
. "$repo/ops/lib/watchdog-verdict.sh"

# Never the real one, on a machine that has it.
export WATCHDOG_HOST_DIR="$work/no-server"

failures=0
pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1" >&2; failures=$((failures + 1)); }

# expect <verdict> <label> [VAR=value ...], starting from a healthy bot.
expect() {
  local want="$1" label="$2" got; shift 2
  got="$(
    W_STATE=running W_HEALTH=healthy W_RESTARTS=0 W_DB=ok W_INTERVAL=720 W_APPROVAL=automatic
    W_OVERDUE=-60 W_STATUS=published W_POST_AGE=5
    for pair in "$@"; do declare "$pair"; done
    watchdog_verdict
  )"
  if [[ "$got" == "$want" ]]; then pass "$label"; else fail "$label — wanted '$want', got '$got'"; fi
}

expect "ok healthy" "a healthy bot is left alone"
expect "ok starting" "a bot that is still starting is left alone" W_HEALTH=starting
expect "incident container_restarting" "a crash loop is not a bot that is starting" W_HEALTH=starting W_RESTARTS=1
expect "ok healthy" "a crash it recovered from is over" W_RESTARTS=3
expect "incident container_missing" "a missing container cannot be restarted" W_STATE=missing
expect "restart container_stopped" "a stopped bot is restarted" W_STATE=stopped
expect "restart container_unhealthy" "an unhealthy bot is restarted" W_HEALTH=unhealthy
expect "incident healthcheck_missing" "a lost healthcheck is reported" W_HEALTH=none
expect "incident database_probe_failed" "an unreadable database is reported" W_DB=failed
expect "ok schedule_paused" "the owner's pause is respected" W_INTERVAL=none W_POST_AGE=900
expect "incident publication_unresolved" "an uncertain publication is never restarted" \
  W_INTERVAL=none W_STATUS=publication_unresolved
expect "ok healthy" "a run in progress is not a stuck schedule" W_OVERDUE=120
expect "restart schedule_stuck" "a stuck schedule is restarted" W_OVERDUE=121
expect "ok healthy" "36 hours without a post is still ordinary" W_POST_AGE=36
expect "incident publishing_stopped" "37 hours without a post is not" W_POST_AGE=37 W_STATUS=scheduled_run_failed
expect "ok healthy" "a daily schedule gets three days" W_INTERVAL=1440 W_POST_AGE=72
expect "incident publishing_stopped" "and not more" W_INTERVAL=1440 W_POST_AGE=73
expect "incident publishing_stopped" "a channel with no post at all is reported" W_POST_AGE=none
expect "ok healthy" "manual approval may be silent" W_APPROVAL=manual W_POST_AGE=900

# The whole script, streamed to bash -s exactly as the workflow does it.
cat > "$work/docker" <<'FAKE'
#!/usr/bin/env bash
case "$1" in
  ps) cat "$FAKE/id" ;;
  exec) cat >/dev/null; cat "$FAKE/facts" ;;
  restart) echo restart >> "$FAKE/calls"; cp "$FAKE/health_after" "$FAKE/health"; echo true > "$FAKE/running" ;;
  inspect) case "$3" in
      *Health*) cat "$FAKE/health" ;;
      *Running*) cat "$FAKE/running" ;;
      *RestartCount*) cat "$FAKE/restarts" ;;
    esac ;;
  *) echo "unexpected docker call: $*" >&2; exit 2 ;;
esac
FAKE
chmod +x "$work/docker"
# The script runs on the Linux host. macOS has no `timeout`, and without it the
# database probe would look failed here for a reason that is not the script's.
printf '#!/usr/bin/env bash\nshift\nexec "$@"\n' > "$work/timeout"
chmod +x "$work/timeout"
export PATH="$work:$PATH"

# run <allow_restart> <id> <running> <health> <health after restart> <facts>
run() {
  echo "$2" > "$work/id"; echo "$3" > "$work/running"; echo "$4" > "$work/health"
  echo "$5" > "$work/health_after"; echo "$6" > "$work/facts"; echo "${7:-0}" > "$work/restarts"; : > "$work/calls"
  cat "$repo/ops/lib/watchdog-verdict.sh" "$repo/ops/watchdog.sh" |
    FAKE="$work" DOCKER="$work/docker" WATCHDOG_ALLOW_RESTART="$1" \
      WATCHDOG_CONFIRM_SECONDS=0 WATCHDOG_RECOVER_SECONDS=2 WATCHDOG_POLL_SECONDS=1 bash -s | tail -n 1
}
expect_run() {
  local label="$1" want="$2" restarts="$3"; shift 3
  local got; got="$(run "$@")"
  local count; count="$(grep -c . "$work/calls" || true)"
  if [[ "$got" == "Verdict $want" && "$count" == "$restarts" ]]; then pass "$label"
  else fail "$label — got '$got' with $count restart(s)"; fi
}
good="ok 720 automatic -60 published 5"

expect_run "healthy end to end" "action=ok reason=healthy" 0 true abc true healthy healthy "$good"
expect_run "an unhealthy bot is restarted once and recovers" \
  "action=restarted reason=container_unhealthy" 1 true abc true unhealthy healthy "$good"
expect_run "a restart that does not help becomes an incident" \
  "action=incident reason=container_unhealthy_not_recovered" 1 true abc true unhealthy unhealthy "$good"
expect_run "an open incident forbids another restart" \
  "action=incident reason=container_unhealthy" 0 false abc true unhealthy healthy "$good"
expect_run "a missing container is an incident" \
  "action=incident reason=container_missing" 0 true "" true healthy healthy "$good"
expect_run "a crash loop is an incident, not a recovery" \
  "action=incident reason=container_restarting" 0 true abc true starting healthy "$good" 4
expect_run "a malformed database answer is not believed" \
  "action=incident reason=database_probe_failed" 0 true abc true healthy healthy "ok 720 automatic \$(id) published 5"

# An open incident is closed by a bot that is well, not by one still starting.
if grep -qF '[[ -n "$NUMBER" && "$REASON" != starting ]]' "$repo/.github/workflows/watchdog.yml"; then
  pass "a starting bot does not close an incident"
else
  fail "a starting bot closes an open incident"
fi

# The workflow must stream both files, verdict first, or none of this runs.
if grep -qF 'cat ops/lib/watchdog-verdict.sh ops/watchdog.sh |' "$repo/.github/workflows/watchdog.yml"; then
  pass "the workflow runs the script tested here"
else
  fail "the workflow no longer streams the tested script"
fi

echo
if (( failures == 0 )); then
  echo "the watchdog restarts only when it should"
else
  echo "$failures watchdog check(s) failed" >&2
  exit 1
fi
