# Current Status

Last verified: **2026-12-31**, from a read-only
[production inspection](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/52922634905) at 07:20 UTC.

## Production

| Item | Verified state |
| --- | --- |
| Release | **v2.2.35** at [`7c785f0`](https://github.com/ferbert-dev/telegram-news-agent/commit/7c785f0), deployed 2026-12-30 |
| Image | `ghcr.io/ferbert-dev/telegram-news-agent:v2.2.35` |
| Runtime | NestJS — `dist/composition/runtime-entry.js`, workers `telegram-polling`, `news-scheduler`, `telegram-news-jobs`, `runtime-health` |
| Rollback | An earlier release through the `rollback-production` operation, see [releases](releases.md#rolling-back). Legacy `src/telegram-bot.js` also ships in the same image, unstarted — see the [runbook](nestjs-cutover-runbook.md) |
| Container | Running, 0 restarts, not OOM-killed, started 2026-12-30 19:58 UTC |
| Release gate | Healthy |
| Watchdog | Runs on the server every 15 minutes since v2.2.2. A [workflow check](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/51558246831) on 2026-12-24 at 09:43 UTC found the bot healthy and the timer's own run 2 minutes old. GitHub's schedule starts only a few runs a day, see [watchdog](watchdog.md) |
| Telegram | Bot answers, polling mode, no webhook, 0 pending updates, channel reachable |
| Channel | Automatic approval, a run every 12 hours, night pause 22:00–08:00 Europe/Madrid. Last scheduled run, on v2.2.35, 2026-12-31 07:05 UTC: published the full, enriched article, written in one request of 270 seconds. The run before it, 2026-12-30 19:04 UTC on v2.2.34, **published nothing** ([#333](https://github.com/ferbert-dev/telegram-news-agent/issues/333)) |
| Database | PostgreSQL 17, 42 ordered migrations; v2.2.11 added one, a column right that lets `service_role` save the same AI usage event twice |
| AI | OpenAI, Gemini and Exa keys present. OpenAI drafts and enrichment succeed; choosing among feed candidates succeeded in the first run on v2.1.1 (#197) |

The run that published nothing had chosen its story, then PostgreSQL refused to
save the result of the search: `unsupported Unicode escape sequence`. The ten
latest failed searches, back to 2026-10-27, all ended this way. Since v2.2.35
(#334) the characters PostgreSQL refuses, NUL and half of an emoji, are removed or
replaced before saving, and the inspection prints the
step and the kind of a failed search. `/panel`, new in v2.2.0, was not tried by hand in the production chat when this was checked, and neither was `/settings` after its move to
TypeScript in v2.2.6, `/stats` after its move in v2.2.8, `/status` after its
move in v2.2.14, or `/labs` after its move in v2.2.17.

Since v2.2.31 (#318) a refused draft no longer ends the run: the article is set
aside and the next one is tried, at most three in all (#316). It was tried on
the integration stage before the release, on the article that had cost three
earlier runs their post. The model wrote 7 sentences where the limit is 5, was
told so, and wrote 7 again (#319). The article was set aside, and the same run
published the next one, full and enriched, to the test channel. Since v2.2.32
(#321) an answer refused only for its length is handed back to the model to be
cut. Seen live in the
[trial of v2.2.33](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/52714878010)
on the integration stage: a first draft of 6 sentences was refused and handed
back, and the second one was accepted and published.
Since v2.2.33 a finished article that misses 185-220 words no longer gives way to
the short baseline: after two misses another model is asked to edit it (#325),
and then the closest attempt ships, up to 330 words (#324). The trial on the
integration stage published an enriched article that fitted at once, so the third
request and an article out of range are covered by tests only.
Since v2.2.34 the third request goes to `gpt-5.2` instead of Gemini, and an
article gets up to five Exa searches instead of three. `gpt-5.4` stays the main
model: GPT-6 models, tried on the integration stage on 2026-12-30, are not in
the owner's free daily allowance. `gpt-5.4` writes the article at `xhigh` effort with
up to 480 seconds. Two trials on the stage, [one](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/52737439985)
and [two](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/52742301616), published enriched articles; the first writing
call took 277 and 172 seconds.
Refusing a draft with an invented source is covered by tests only. The editorial pass checks the
word count itself, not through this validator. Also covered by tests only: sending an article back for being too close to its baseline, from
v2.2.28; the searches for news, feeds and facts of the Exa
adapter from v2.2.27 and the OpenAI adapter from v2.2.26; the Gemini adapter
from v2.2.24, because OpenAI answers; the message to the owner after a process
was killed during a send, from v2.2.25 (#291); and a lost answer from Telegram,
from v2.2.22.
The stage used to be refused for lack of memory (15 of 26 starts); since
#274 it needs 416 MiB instead of 448.

The ban on war as a main subject was tried on the integration stage on
2026-12-25 and can be switched on in `/settings`
([result](https://github.com/ferbert-dev/telegram-news-agent/issues/235)). It is off in production.

Release evidence: [CI on the release commit](https://github.com/ferbert-dev/telegram-news-agent/commit/7c785f005cd050799446d55d4f96d92258c84b56/checks),
[release and deploy](https://github.com/ferbert-dev/telegram-news-agent/actions/runs/52828561248).

## Known issues

1. **The Exa daily search cap is counted per process**, so a restart resets it.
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

1. Read the first posts written at `xhigh` effort (from 2026-12-31) and judge
   whether they are better.
2. Only then, on an explicit decision, retire the legacy runtime —
   [ticket 0006](../tickets/0006-retire-legacy-runtime.md). Typed code
   imports no legacy module any more. Still to do before a deletion: the
   operator commands that run one, and a rollback that means the previous
   image.

## Release boundary

Production deploys only on a `vX.Y.Z` tag cut from a `release/*` branch; a
merge to `main` deploys nothing. Do not retire the legacy runtime, disable
rollback infrastructure, rotate secrets or change production settings without
explicit authority for that action.
