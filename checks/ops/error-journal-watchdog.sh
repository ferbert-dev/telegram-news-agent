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
  'bash -s -- ack '*) echo ack >> "$FAKE/ack"; [[ ! -f "$FAKE/fail_ack" ]] ;;
  *) exit 1 ;;
esac
MOCK
cat > "$work/gh" <<'MOCK'
#!/usr/bin/env bash
case "$1 $2" in
  'api --paginate') cat "$FAKE/issues" ;;
  'label create') : ;;
  'issue create') printf '%s\n' "$*" >> "$FAKE/created"; echo 'https://github.com/x/y/issues/42' ;;
  *) exit 1 ;;
esac
MOCK
chmod +x "$work/ssh" "$work/gh"
export PATH="$work:$PATH" FAKE="$work" ORACLE_USER=operator ORACLE_HOST=example GH_REPO=x/y
fp="$(printf '%064d' 0)"
printf '[{"id":"00000000-0000-4000-8000-000000000001","source":"scheduler","code":"failed","occurrences":2,"fingerprint":"%s","frames":["src/news.ts:12"]}]\n' "$fp" > "$work/rows"
echo '[[]]' > "$work/issues"
"$repo/ops/error-journal-watchdog.sh"
[[ "$(wc -l < "$work/created" | tr -d ' ')" == 1 && "$(wc -l < "$work/ack" | tr -d ' ')" == 1 ]]
printf '[[{"number":42,"user":{"login":"github-actions[bot]"},"body":"<!-- error-fingerprint:%s -->"}]]\n' "$fp" > "$work/issues"
"$repo/ops/error-journal-watchdog.sh"
[[ "$(wc -l < "$work/created" | tr -d ' ')" == 1 && "$(wc -l < "$work/ack" | tr -d ' ')" == 2 ]]
touch "$work/fail_ack"
if "$repo/ops/error-journal-watchdog.sh" 2>/dev/null; then echo 'ack failure accepted' >&2; exit 1; fi
rm "$work/fail_ack"
printf '[{"id":"bad","source":"$(touch /tmp/injected)","code":"failed","occurrences":1,"fingerprint":"%s","frames":[]}]\n' "$fp" > "$work/rows"
if "$repo/ops/error-journal-watchdog.sh" 2>/dev/null; then echo 'invalid input accepted' >&2; exit 1; fi
[[ "$(wc -l < "$work/created" | tr -d ' ')" == 1 ]]
echo 'error journal bridge checks passed'
