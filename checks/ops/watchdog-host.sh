#!/usr/bin/env bash
#
# The watchdog's schedule on the server, with a fake docker, curl and systemd.
# It writes to the owner unattended, so what matters is that it says each thing
# once, says it again if Telegram refused, and never restarts in a loop.
#
set -Eeuo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0
pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1" >&2; failures=$((failures + 1)); }
check() { local label="$1"; shift; if "$@"; then pass "$label"; else fail "$label"; fi; }

app="$work/app" bin="$work/bin"
mkdir -p "$app/ops/lib" "$bin"
cp "$repo/ops/watchdog-host.sh" "$repo/ops/watchdog.sh" "$repo/ops/install-watchdog-timer.sh" "$app/ops/"
cp "$repo/ops/lib/watchdog-verdict.sh" "$app/ops/lib/"
printf 'TELEGRAM_BOT_TOKEN=123:fake_token\nTELEGRAM_CHANNEL_ID="@news"\n' > "$app/.env.production"

cat > "$bin/docker" <<'FAKE'
#!/usr/bin/env bash
case "$1" in
  ps) echo abc ;;
  exec) if grep -q review_chat_id; then cat "$FAKE/chat"; else cat "$FAKE/facts"; fi ;;
  restart) echo restart >> "$FAKE/restarts"; cp "$FAKE/health_after" "$FAKE/health" ;;
  inspect) case "$3" in
      *Health*) cat "$FAKE/health" ;;
      *Running*) echo true ;;
      *RestartCount*) echo 0 ;;
    esac ;;
  *) exit 2 ;;
esac
FAKE
cat > "$bin/curl" <<'FAKE'
#!/usr/bin/env bash
cat >> "$FAKE/curl_stdin"
[[ ! -e "$FAKE/telegram_down" ]] || exit 22
printf '%s\n' "$*" >> "$FAKE/messages"
FAKE
# Runs nothing as root: it records the units and starts the service itself.
cat > "$bin/sudo" <<'FAKE'
#!/usr/bin/env bash
[[ "$1" == -n && ! -e "$FAKE/no_sudo" ]] || exit 1
case "$2" in
  tee) cat > "$FAKE/$(basename "$3")" ;;
  systemctl)
    echo "${*:3}" >> "$FAKE/systemctl"
    [[ "$3" != start ]] || "$(sed -n 's/^ExecStart=//p' "$FAKE/$4")" >/dev/null ;;
  *) exit 2 ;;
esac
FAKE
# macOS has neither timeout nor flock, and CI must not touch its own systemd.
# This flock refuses only the lock that a release holds.
printf '#!/usr/bin/env bash\nshift\nexec "$@"\n' > "$bin/timeout"
printf '#!/usr/bin/env bash\nexit 0\n' > "$bin/systemctl"
printf '#!/usr/bin/env bash\n[[ "$1" != -w || ! -e "$FAKE/releasing" ]] || exit 1\n[[ "$1" != -w ]] || echo lock >> "$FAKE/locks"\n' > "$bin/flock"
chmod +x "$bin"/*
export PATH="$bin:$PATH" FAKE="$work" WATCHDOG_HOST_DIR="$app"
export WATCHDOG_CONFIRM_SECONDS=0 WATCHDOG_RECOVER_SECONDS=1 WATCHDOG_POLL_SECONDS=1

: > "$work/messages"; : > "$work/restarts"
echo "chat=@news 4242" > "$work/chat"
echo "ok 720 automatic -60 published 5" > "$work/facts"
# tick <health> <health after a restart>
tick() { echo "$1" > "$work/health"; echo "$2" > "$work/health_after"; "$app/ops/watchdog-host.sh" > "$work/out" 2>&1; }
sent() { [[ "$(grep -c chat_id= "$work/messages")" == "$1" ]]; }
restarted() { [[ "$(grep -c . "$work/restarts")" == "$1" ]]; }
last() { tail -n 1 "$work/messages" | grep -qF -- "$1"; }

# A first check that already finds trouble still knows whom to tell.
echo "ok none automatic 0 publication_unresolved 5" > "$work/facts"
tick healthy healthy
check "an incident on the very first check is reported" sent 1
echo "ok 720 automatic -60 published 5" > "$work/facts"
tick healthy healthy
: > "$work/messages"
tick healthy healthy
check "a healthy bot sends nothing" sent 0
check "and records that the check ran" test -s "$app/.watchdog-last-run"
check "and the private chat is remembered" grep -qx "@news 4242" "$app/.watchdog-chat"

tick unhealthy healthy
check "a hung bot is restarted" restarted 1
check "and the owner is told once" sent 1
check "that it is back" last "Перезапустил"
tick healthy healthy
check "the next healthy check adds no second message" sent 1

touch "$work/telegram_down"
tick unhealthy unhealthy
check "a refused message does not count as sent" sent 1
rm "$work/telegram_down"
tick unhealthy unhealthy
check "it is sent at the next check" sent 2
check "as an outage" last "🔴"
tick unhealthy unhealthy
check "an open incident is not repeated" sent 2
check "and is not restarted again" restarted 2
tick starting starting
check "a starting bot is not called recovered" sent 2
tick healthy healthy
check "the recovery is reported" last "снова работает"
check "once" sent 3
# Telegram being down changes what is said, never what is done.
touch "$work/telegram_down"
tick unhealthy healthy
check "a new incident may restart again" restarted 3
tick healthy healthy
tick unhealthy healthy
check "undelivered messages do not stop the next restart" restarted 4
rm "$work/telegram_down"
tick healthy healthy
check "they arrive together after the recovery" sent 4
check "none lost" test "$(tail -n 2 "$work/messages" | grep -c "Перезапустил")" = 2
tick healthy healthy
check "and only once" sent 4

# The workflow runs the same script over ssh, with its own idea of permission.
workflow() {
  echo "$1" > "$work/health"; echo "$2" > "$work/health_after"
  cat "$app/ops/lib/watchdog-verdict.sh" "$app/ops/watchdog.sh" | WATCHDOG_ALLOW_RESTART=true bash -s > "$work/out"
}
workflow unhealthy unhealthy
check "the workflow restarts it" restarted 5
tick unhealthy unhealthy
check "the server does not restart it a second time" restarted 5
workflow unhealthy unhealthy
check "nor does the workflow" restarted 5
workflow healthy healthy
: > "$work/messages"
tick unhealthy unhealthy
check "a recovery only the workflow saw is reported with the new incident" \
  bash -c 'grep -q "снова работает" "$FAKE/messages" && tail -n 1 "$FAKE/messages" | grep -q "🔴"'
tick healthy healthy

sed 's/@news/@other/' "$app/.env.production" > "$app/env" && mv "$app/env" "$app/.env.production"
: > "$work/messages"
tick unhealthy healthy
check "the owner of another channel is not told" sent 0
sed 's/@other/@news/' "$app/.env.production" > "$app/env" && mv "$app/env" "$app/.env.production"
tick healthy healthy
check "nor is this owner told about the other channel" sent 0
sed 's/@news/@other/' "$app/.env.production" > "$app/env" && mv "$app/env" "$app/.env.production"
echo "chat=@other 777" > "$work/chat"
tick healthy healthy
check "a new channel's owner is looked up at once, and gets what waited" last "chat_id=777"
sed 's/@other/@news/' "$app/.env.production" > "$app/env" && mv "$app/env" "$app/.env.production"
echo "chat=@news 4242" > "$work/chat"
for i in {1..14}; do echo "event $i"; done > "$app/.watchdog-outbox-news"
: > "$work/messages"
tick healthy healthy
check "a long backlog goes out in parts" sent 2
check "all of it, oldest first" test "$(grep -oE 'event [0-9]+' "$work/messages" | tr -dc '0-9\n' | xargs)" = "$(seq 14 | xargs)"

check "the token is never an argument" bash -c '! grep -q fake_token "$FAKE/messages" && grep -q fake_token "$FAKE/curl_stdin"'

tick healthy healthy
touch -t 200001010000 "$app/.watchdog-chat"; echo "chat=@news -100777" > "$work/chat"
tick healthy healthy
check "a former owner is forgotten, and a group never becomes one" test ! -e "$app/.watchdog-chat"

before="$(grep -c . "$work/restarts")"
touch "$work/releasing"; tick unhealthy healthy; rm "$work/releasing"
check "nothing happens during a release" restarted "$before"
touch "$app/.watchdog-disabled"; tick unhealthy healthy; rm "$app/.watchdog-disabled"
check "nothing happens while it is paused" restarted "$before"

echo "chat=@news 4242" > "$work/chat"
# The lock covers the check and the record of its result, taken once.
: > "$work/locks"
tick healthy healthy
check "one check takes the shared lock once" test "$(grep -c . "$work/locks")" = 1
touch "$app/.watchdog-disabled"; workflow unhealthy healthy; rm "$app/.watchdog-disabled"
check "the pause stops the workflow too" bash -c 'grep -q "Standing aside" "$FAKE/out"'
mv "$app/ops/watchdog.sh" "$work/saved"; echo "@news 4242" > "$app/.watchdog-chat"
tick healthy healthy
check "a check that breaks is reported" last "проверка бота не сработала"
mv "$work/saved" "$app/ops/watchdog.sh"

install_timer() { "$app/ops/install-watchdog-timer.sh" >/dev/null 2>&1; }
rm -f "$app/.watchdog-chat" "$app/.watchdog-last-run"
check "the timer is installed" install_timer
check "the owner is looked up while the release is healthy" grep -qx "@news 4242" "$app/.watchdog-chat"
unit="$work/telegram-news-agent-watchdog"
check "it runs as the deploy user, not as root" grep -qx "User=$(id -un)" "$unit.service"
check "every 15 minutes" grep -qxF 'OnCalendar=*:11/15' "$unit.timer"
check "and after a reboot" grep -qx 'enable --now telegram-news-agent-watchdog.timer' "$work/systemctl"
check "and has run once" test -s "$app/.watchdog-last-run"
touch "$work/no_sudo"
check "without sudo the installation says it failed" bash -c '! "$0" >/dev/null 2>&1' "$app/ops/install-watchdog-timer.sh"

check "a release takes the lock the watchdog takes" bash -c 'grep -qF "flock -w 600 /opt/telegram-news-agent/.watchdog-lock" "$0/.github/workflows/deploy.yml" && grep -qF "/.watchdog-lock" "$0/ops/watchdog.sh"' "$repo"
for file in ops/watchdog-host.sh ops/watchdog.sh ops/lib/watchdog-verdict.sh ops/install-watchdog-timer.sh; do
  check "the deployment bundle installs ${file}" grep -qF "$file deployment/$file" "$repo/.github/workflows/deploy.yml"
done

echo
if (( failures == 0 )); then echo "the server's own watchdog says each thing once"
else echo "$failures host watchdog check(s) failed" >&2; exit 1; fi
