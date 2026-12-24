# Current Status

Last verified: **2026-12-24**, from a read-only
[production inspection](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/51555605666) at 09:28 UTC, right after the v2.2.2 deploy.

## Production

| Item | Verified state |
| --- | --- |
| Release | **v2.2.2** at [`6c05c73`](https://github.com/ferbert-dev/telegram-news-agent/commit/6c05c73), deployed 2026-12-24 |
| Image | `ghcr.io/ferbert-dev/telegram-news-agent:v2.2.2` |
| Runtime | NestJS — `dist/composition/runtime-entry.js`, workers `telegram-polling`, `news-scheduler`, `telegram-news-jobs`, `runtime-health` |
| Rollback | An earlier release through the `rollback-production` operation, see [releases](releases.md#rolling-back). Legacy `src/telegram-bot.js` also ships in the same image, unstarted — see the [runbook](nestjs-cutover-runbook.md) |
| Container | Running, 0 restarts, not OOM-killed, started 2026-12-24 09:26 UTC |
| Release gate | Healthy |
| Watchdog | Runs on the server every 15 minutes since v2.2.2. A [workflow check](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/51558246831) at 09:43 UTC found the bot healthy and the timer's own run 2 minutes old. GitHub's schedule starts only a few runs a day, see [watchdog](watchdog.md) |
| Telegram | Bot answers, polling mode, no webhook, 0 pending updates, channel reachable |
| Channel | Automatic approval, a run every 12 hours, night pause 22:00–08:00 Europe/Madrid. Last scheduled run, on v2.1.2, 2026-12-24 08:26 UTC: published |
| Database | PostgreSQL 17, 40 ordered migrations; v2.2.2 added none |
| AI | OpenAI, Gemini and Exa keys present. OpenAI drafts and enrichment succeed; choosing among feed candidates succeeded in the first run on v2.1.1 (#197) |

No scheduled run has happened on v2.2.2 yet; the next one is due 2026-12-24
20:28 UTC. `/panel`, new in v2.2.0, was not tried by hand in the production
chat when this was checked.

Release evidence: [CI on the release commit](https://github.com/ferbert-dev/telegram-news-agent/commit/6c05c733515883418953137815b59f82ac491dde/checks),
[release and deploy](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/51555150186).

## Known issues

1. **A run fails when every recent article is a duplicate or a possible one.** It
   ends with an error instead of searching seven days back. Fixed on `main` in
   #218, not yet released. Recorded on 2026-09-29 as a problem of blocked pages;
   a blocked page alone falls back to the article's summary.
2. **The Exa daily search cap is counted per process**, so a restart resets it.
   It bounds a run, not a calendar day.

## How v2.0.0 got here

The NestJS runtime ran on an isolated integration stage — its own bot, channel,
database and AI keys — from 2026-09-08 to 2026-09-10 before it replaced the
legacy runtime:

- manual `/news`, preview, Publish, Reject and `/settings` exercised by hand;
- **8 unattended scheduled runs**, one every three hours, with automatic
  approval: **7 published**, 1 failed on provider timeouts;
- **one full night with zero events** between 22:00 and 08:00 Madrid — the
  night pause refuses before research starts, so it costs nothing — and the
  first run of the morning at 08:00:21.

Then: a backup proven by restore, a release branch, a tag, and a health-gated
deploy. The pilot's criteria and results are in
[nestjs-cutover-readiness.md](nestjs-cutover-readiness.md).

## Next

1. Read the first posts written by v2.1.2 and judge whether the wording is
   simple enough.
2. Re-check the extraction-failure runs above.
3. Only then, on an explicit decision, retire the legacy runtime —
   [ticket 0006](../tickets/0006-retire-legacy-runtime.md). Thirty legacy
   modules are still reached from typed code, so that is a porting job before
   it is a deletion.

## Release boundary

Production deploys only on a `vX.Y.Z` tag cut from a `release/*` branch; a
merge to `main` deploys nothing. Do not retire the legacy runtime, disable
rollback infrastructure, rotate secrets or change production settings without
explicit authority for that action.
