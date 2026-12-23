#!/usr/bin/env bash
# Runner-side bridge. Database details and messages never enter workflow output.
set -Eeuo pipefail
: "${ORACLE_HOST:?}" "${ORACLE_USER:?}" "${GH_REPO:?}"
target="${ORACLE_USER}@${ORACLE_HOST}"
remote() {
  # Arguments after the fixed mode are validated UUID, hex fingerprint and integer.
  ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 "$target" "bash -s -- $*" <<'REMOTE'
set -Eeuo pipefail
container="$(docker ps -aq --filter 'name=^/telegram-news-agent-bot-1$')"
[[ -n "$container" ]] || exit 1
docker exec -i "$container" node --input-type=module - "$@" 2>/dev/null <<'NODE'
import pg from 'pg';
const client = new pg.Client({connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000, query_timeout: 20000});
await client.connect();
try {
  if (process.argv[2] === 'read') {
    const {rows} = await client.query(`select id, fingerprint, source, code, occurrences, stack from management.events where read_at is null and resolved_at is null order by first_seen_at, id limit 5`);
    // Extract only own-code locations on the host. Never transmit the stack itself.
    const safe = rows.map(({stack, ...row}) => ({...row, frames: [...new Set((stack || '').match(/(?:^|[ (])src\/[A-Za-z0-9_./-]+\.ts:[1-9][0-9]*/gm)?.map(s => s.trim().replace(/^\(/, '')) || [])].filter(s => !s.includes('..')).slice(0, 5)}));
    console.log(JSON.stringify(safe));
  } else if (process.argv[2] === 'ack') {
    const [id, fingerprint, issue] = process.argv.slice(3);
    const updated = await client.query(`update management.events set issue_number=$1, read_at=coalesce(read_at,now()) where id=$2 and fingerprint=$3 and read_at is null and resolved_at is null`, [Number(issue), id, fingerprint]);
    if (!updated.rowCount) {
      const existing = await client.query(`select 1 from management.events where id=$1 and fingerprint=$2 and read_at is not null`, [id, fingerprint]);
      if (!existing.rowCount) process.exitCode = 1;
    }
  } else process.exitCode = 1;
} finally { await client.end(); }
NODE
REMOTE
}
rows="$(remote read)" || { echo 'Error journal read failed' >&2; exit 1; }
# Fail closed on any invalid field, before any issue search or write.
if ! jq -e 'type == "array" and length <= 5 and all(.[]; (.id | type == "string" and test("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")) and (.fingerprint | type == "string" and test("^[0-9a-f]{64}$")) and (.source | type == "string" and test("^[a-z0-9][a-z0-9._:-]{0,63}$")) and (.code | type == "string" and test("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")) and (.occurrences | type == "number" and floor == . and . >= 1 and . <= 2147483647) and (.frames | type == "array" and length <= 5 and all(.[]; type == "string" and test("^src/[A-Za-z0-9_./-]+\\.ts:[1-9][0-9]{0,8}$") and (contains("..") | not))))' <<<"$rows" >/dev/null; then
  echo 'Error journal returned invalid data' >&2; exit 1
fi
count="$(jq 'length' <<<"$rows")"
for ((i=0; i<count; i++)); do
  row="$(jq -c ".[${i}]" <<<"$rows")"
  id="$(jq -r .id <<<"$row")"; fingerprint="$(jq -r .fingerprint <<<"$row")"
  source="$(jq -r .source <<<"$row")"; code="$(jq -r .code <<<"$row")"; occurrences="$(jq -r .occurrences <<<"$row")"
  marker="<!-- error-fingerprint:${fingerprint} -->"
  # Query every page and trust only issues opened by our automation.
  issues="$(gh api --paginate --slurp "repos/${GH_REPO}/issues?labels=bot-error&state=open&per_page=100")"
  number="$(jq -r --arg marker "$marker" '[.[][] | select(.user.login == "github-actions[bot]" and (.pull_request | not) and ((.body // "") | contains($marker))) | .number][0] // empty' <<<"$issues")"
  if [[ -z "$number" ]]; then
    gh label create bot-error --color B60205 --description 'Application error journal' 2>/dev/null || true
    body="$(printf '%s\n\nSource: `%s`\nCode: `%s`\nOccurrences: %s\nFingerprint: `%s`\n' "$marker" "$source" "$code" "$occurrences" "$fingerprint")"
    frames="$(jq -r '.frames[] | "- `" + . + "`"' <<<"$row")"
    [[ -z "$frames" ]] || body+="$(printf '\n\nFrames:\n%s' "$frames")"
    url="$(gh issue create --repo "$GH_REPO" --title "Bot error: ${source} ${code}" --label bot-error --body "$body")"
    [[ "$url" =~ /issues/([1-9][0-9]*)$ ]] || { echo 'Issue creation returned invalid identifier' >&2; exit 1; }
    number="${BASH_REMATCH[1]}"
  fi
  [[ "$number" =~ ^[1-9][0-9]{0,9}$ ]] && (( number <= 2147483647 )) || { echo 'Invalid issue identifier' >&2; exit 1; }
  remote ack "$id" "$fingerprint" "$number" >/dev/null || { echo 'Error journal acknowledgment failed' >&2; exit 1; }
done
