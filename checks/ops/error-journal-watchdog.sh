#!/usr/bin/env bash
set -Eeuo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat > "$work/ssh" <<'MOCK'
#!/usr/bin/env bash
cat >/dev/null
case "${*: -1}" in
  'bash -s -- read') cat "$FAKE/rows" ;;
  'bash -s -- resolve '*) echo "${*: -1}" >> "$FAKE/resolved" ;;
  'bash -s -- ack '*) echo ack >> "$FAKE/ack"; [[ ! -f "$FAKE/fail_ack" ]] ;;
  *) exit 1 ;;
esac
MOCK
cat > "$work/gh" <<'MOCK'
#!/usr/bin/env bash
case "$1 $2" in
  'api --paginate') cat "$FAKE/issues" ;;
  'api repos/x/y/issues/7') echo closed ;;
  'api repos/x/y/issues/8') echo open ;;
  'label create') : ;;
  'issue create') echo issue >> "$FAKE/created"; echo 'https://github.com/x/y/issues/42' ;;
  *) exit 1 ;;
esac
MOCK
chmod +x "$work/ssh" "$work/gh"
export PATH="$work:$PATH" FAKE="$work" ORACLE_USER=operator ORACLE_HOST=example GH_REPO=x/y
# Explicit, because the bash on macOS does not stop on a false [[ ]].
fail() { echo "error journal bridge check failed at line ${BASH_LINENO[0]}" >&2; exit 1; }
fp="$(printf '%064d' 0)"
printf '{"tracked":[],"events":[{"id":"00000000-0000-4000-8000-000000000001","source":"scheduler","code":"failed","occurrences":2,"fingerprint":"%s","frames":["dist/news.js:12"]}]}\n' "$fp" > "$work/rows"
echo '[[]]' > "$work/issues"
"$repo/ops/error-journal-watchdog.sh"
[[ "$(wc -l < "$work/created" | tr -d ' ')" == 1 && "$(wc -l < "$work/ack" | tr -d ' ')" == 1 ]] || fail
printf '[[{"number":42,"user":{"login":"github-actions[bot]"},"body":"<!-- error-fingerprint:%s -->"}]]\n' "$fp" > "$work/issues"
"$repo/ops/error-journal-watchdog.sh"
[[ "$(wc -l < "$work/created" | tr -d ' ')" == 1 && "$(wc -l < "$work/ack" | tr -d ' ')" == 2 ]] || fail
touch "$work/fail_ack"
if "$repo/ops/error-journal-watchdog.sh" 2>/dev/null; then echo 'ack failure accepted' >&2; exit 1; fi
rm "$work/fail_ack"
printf '{"tracked":[],"events":[{"id":"bad","source":"$(touch /tmp/injected)","code":"failed","occurrences":1,"fingerprint":"%s","frames":[]}]}\n' "$fp" > "$work/rows"
if "$repo/ops/error-journal-watchdog.sh" 2>/dev/null; then echo 'invalid input accepted' >&2; exit 1; fi
[[ "$(wc -l < "$work/created" | tr -d ' ')" == 1 ]] || fail
# Only a closed issue resolves its events, so a recurrence is reported again.
echo '{"events":[],"tracked":[7,8]}' > "$work/rows"
"$repo/ops/error-journal-watchdog.sh"
[[ "$(cat "$work/resolved")" == 'bash -s -- resolve 7' ]] || fail
# The frames come out of a production stack: compiled files under /app.
frames="$(sed -n "s/.*match(\(.*\)\/g) || .*/\1\/g/p" "$repo/ops/error-journal-watchdog.sh")"
[[ "$(node -e "console.log(('Error: x (src/fake.ts:1)\\n at a (file:///app/dist/telegram/w.js:12:5)\\n at b (/app/node_modules/pg/dist/x.js:3:1)'.match(${frames}) || []).join())")" == dist/telegram/w.js:12 ]] || fail
echo 'error journal bridge checks passed'
