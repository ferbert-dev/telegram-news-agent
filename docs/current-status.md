# Current Status

Last verified: **2026-12-24**, from a read-only
[production inspection](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/51550900616) at 09:01 UTC, right after the v2.2.0 deploy.

## Production

| Item | Verified state |
| --- | --- |
| Release | **v2.2.0** at [`9e409e6`](https://github.com/ferbert-dev/telegram-news-agent/commit/9e409e6), deployed 2026-12-24 |
| Image | `ghcr.io/ferbert-dev/telegram-news-agent:v2.2.0` |
| Runtime | NestJS — `dist/composition/runtime-entry.js`, workers `telegram-polling`, `news-scheduler`, `telegram-news-jobs`, `runtime-health` |
| Rollback | An earlier release through the `rollback-production` operation, see [releases](releases.md#rolling-back). Legacy `src/telegram-bot.js` also ships in the same image, unstarted — see the [runbook](nestjs-cutover-runbook.md) |
| Container | Running, 0 restarts, not OOM-killed, started 2026-12-24 08:59 UTC |
| Release gate | Healthy |
| Watchdog | A [manual run](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/51405757572) at 18:22 UTC found the bot healthy; its own schedule had not started a run by then. Its minutes were changed since, and ticket runs now back it up, see [watchdog](watchdog.md) |
| Telegram | Bot answers, polling mode, no webhook, 0 pending updates, channel reachable |
| Channel | Automatic approval, a run every 12 hours, night pause 22:00–08:00 Europe/Madrid. Last scheduled run, on v2.1.2, 2026-12-24 08:26 UTC: published |
| Database | PostgreSQL 17, 40 ordered migrations; v2.2.0 added none |
| AI | OpenAI, Gemini and Exa keys present. OpenAI drafts and enrichment succeed; choosing among feed candidates succeeded in the first run on v2.1.1 (#197) |

No scheduled run has happened on v2.2.0 yet; the next one is due 2026-12-24
20:28 UTC. `/panel`, new in this release, was not tried by hand in the production
chat when this was checked.

Release evidence: [CI on the release commit](https://github.com/ferbert-dev/telegram-news-agent/commit/9e409e6/checks),
[release and deploy](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/51550466781).

## Known issues

1. **Scheduled runs fail when no ranked article yields readable text.** Some
   publishers block extraction (the New York Times returned 403), and when every
   ranked candidate is blocked the run ends with a plain error. Recorded on
   2026-09-29; not re-checked since.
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
