# Production watchdog

`.github/workflows/watchdog.yml` is scheduled to check the production bot every 15 minutes,
restarts it once when a restart can help, and keeps one GitHub issue labelled
`incident` per outage. It uses no AI and no paid service.

It exists because the bot published nothing from 2026-11-20 to 2026-12-07 while
its container stayed up and healthy, and nothing noticed.

## What it does

| Result | Meaning | Effect |
|---|---|---|
| `ok` | working, or paused by the owner | closes the open incident, if any |
| `restarted` | was down, unhealthy or stuck; healthy again after a restart | opens an incident; the next `ok` closes it |
| `incident` | a restart would not help, did not help, or was already tried | opens or updates the incident |

A problem is confirmed by a second look a minute later, because a release
replaces the container. While an incident is open the bot is never restarted
again: a restart that did not cure it once would only hide the cause.

## Reasons

| Reason | What to do |
|---|---|
| `container_restarting` | crashes and is restarted by Docker again and again; read the log with `inspect-production` |
| `container_stopped`, `container_unhealthy`, `schedule_stuck` | restarted once; if it returns, read the log with `inspect-production` |
| `..._not_recovered`, `..._restart_failed` | the restart did not work: check the last release and roll back if it is the cause |
| `container_missing` | redeploy the current release |
| `healthcheck_missing` | `compose.yaml` on the server lost the bot's healthcheck |
| `database_probe_failed` | the bot is up but PostgreSQL did not answer it, or the channel has no settings row |
| `publishing_stopped` | automatic publishing is on, but no post for three schedule intervals (at least 36 hours): run `inspect-production` and find the failing step |
| `publication_unresolved` | the scheduler paused itself on an uncertain Telegram answer: reconcile the draft ([operations](operations.md)). Never retry blindly, it can post twice |
| `host_unreachable` | SSH failed three times: the server or its network is down |
| `watchdog_failed` | the check itself broke: read the workflow run |

## Limits

- The repository is public, so issues and logs carry states and codes only.
- Only issues opened by `github-actions[bot]` count as incidents.
- The schedule is best effort. GitHub can delay or drop scheduled runs, and
  turns schedules off in a public repository after 60 days without activity.
  On 2026-12-23 it had started none in the first hours after the workflow
  reached `main`.
- The backup is the [ticket worker](ticket-autostart.md): each of its runs,
  every 3 hours from 07:17 to 22:17 Madrid time, starts a check if the last
  completed one is older than 45 minutes. So when scheduled runs are delayed or
  dropped, an outage can go unnoticed for about 3 hours by day and 9 at night.
  To check at once, run the workflow by hand:
  `gh workflow run watchdog.yml --ref main`.
- The backup does not cover the 60-day switch-off: a disabled workflow cannot be
  started by hand either. Turn it on first: `gh workflow enable watchdog.yml`.
- Before stopping production on purpose, set the repository variable
  `WATCHDOG_DISABLED=true`, or the watchdog will start it again.

`npm run test:ops` drives every verdict and the restart path with a fake docker.

## Error journal issues

After the health check, the workflow reads up to five unresolved unread error
journal events and creates or reuses one open `bot-error` issue per fingerprint.
Only the source, code, occurrence count, fingerprint and up to five validated
repository file locations appear publicly; messages and raw stacks stay in the
database. The event is marked read only after an issue exists. A later run
retries unread events, searching for the fingerprint before creating an issue.
Closing the issue resolves the event at the next check, so the same error coming
back later is reported again. A code outside the list in
`src/operations/error-journal.ts` is published as `unexpected_error`; the
original is in the private message. File locations are those of the compiled code
(`dist/...js`). These issues are separate from outage incidents and are not closed by recovery.
If the host or database is unreachable, the bridge fails and retries on a later
run. `npm run test:ops` exercises the bridge using fake commands.
