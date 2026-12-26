# Retire the legacy JS runtime after v2.0.0 has held in production

- Status: Blocked -- not before 2026-09-13, and only on an explicit decision
- Priority: P2
- Type: Refactor / Ops
- Branch: `codex/retire-legacy-runtime` (not yet created)

## Context

v2.0.0 switched production from `src/telegram-bot.js` to the NestJS runtime
(`dist/composition/runtime-entry.js`). The legacy runtime is still in the
repository and in the image on purpose: it is the rollback, and flipping back
is one line in `ops/production-runtime.env` plus a patch release.

The owner's rule: legacy is not removed until the new runtime has held in
production for two to three days, and removing it is a separate decision taken
after that, not a side effect of the cutover.

## Objective

Remove the legacy runtime once it is no longer needed as a rollback, without
removing anything the NestJS runtime still reaches.

## What is not simply deletable

**Measured 2026-09-23: thirty legacy modules are reached from typed code**, by
about forty typed files. An earlier version of this ticket said "five seams",
which counted the `legacy-*.gateway.ts` files rather than what they and the
rest of the typed code actually import. The correct way to count is to resolve
every relative `.js` import in a `.ts` file and keep only those with no `.ts`
twin -- under NodeNext a typed import of a typed file is also written `.js`,
which is what made the first count wrong.

The most-reached are `telegram.js` (six importers), `news-settings.js` (five),
then `ai-usage.js`, `exa-provider.js`, `feed.js`, `excluded-topic-policy.js`
and `telegram-stats.js` with two or three each. The named gateway seams are
only part of it:

| Seam | Legacy modules it reaches |
| --- | --- |
| `legacy-editorial-draft` | none since 2026-12-26 |
| `legacy-editorial-publication` | none since 2026-12-26 |
| `legacy-notion-audit` | none; no typed file imports `notion-audit.js` |
| `legacy-editorial-publication-policy` | none since 2026-12-26 |
| `typed-research-execution` | none since 2026-12-26 |

`legacy-research-execution` was removed from this table: it and its module
were deleted (2026-09-24), the one seam with no porting behind it, matching
the acceptance criterion below.

So this is a porting job first and a deletion second: each of those slices is
ported to TypeScript, its gateway removed, and only then does the module it
wrapped become dead.

**Re-measured 2026-09-24, after "Port settings and scheduling helpers to
TypeScript":** thirty-one legacy modules are reached, both from
`src/composition/runtime-entry.ts` (resolving every relative import and
keeping only specifiers with no `.ts` twin, same rule as above) and from the
compiled `dist/composition/runtime-entry.js` (resolving every relative import
and keeping only the ones whose `dist/**/*.js` file has no `src/**/*.ts`
origin -- the two counts agree). `news-settings.js`, `quiet-hours.js`, and
`excluded-topics.js` got typed twins this round
(`src/settings/domain/news-settings.ts`, `src/scheduler/domain/quiet-hours.ts`,
`src/settings/domain/excluded-topics.ts`) and every typed (`.ts`) importer was
switched to them -- `checks/architecture/nestjs-boundaries.ts` now asserts
directly that no `.ts` file under `src/` resolves an import to any of the four
legacy modules. Only `pipeline-states.js` actually dropped out of the
transitive-reachability count (32 -> 31), because its typed twin
(`src/operations/domain/pipeline-states.ts`) had no other path back in.
`news-settings.js`, `quiet-hours.js`, and `excluded-topics.js` are still
reached transitively -- not by typed code, but by other still-legacy `.js`
modules that import them directly and are themselves still reachable.
`news-settings.js` is imported by `draft.js`, `editorial-enrichment.js`,
`gemini-provider.js`, `openai-provider.js`, `news-curation.js`, and
`telegram-settings.js`; `quiet-hours.js` only by `telegram-settings.js`;
`excluded-topics.js` only by `excluded-topic-policy.js`, exactly as expected
since that module is out of scope for this ticket and is ported separately.
(`pipeline.js`, `research.js`, `telegram-control.js`, `news-scheduler.js`, and
`news-search.js` do import one or both of the first two legacy modules, but
none of the five is itself reachable from `runtime-entry.ts` -- they belong to
the legacy `telegram-bot.js` entrypoint's own require graph, not this one, so
they do not appear in this count.) Retiring those three modules for real needs
the legacy callers themselves ported, not just their typed siblings switched.

**Re-measured 2026-12-24, after porting the `/settings` screen:** twenty-seven
legacy modules are reached from `src/composition/runtime-entry.ts`, counted by
the same rule (twenty-nine just before that change). `telegram-settings.js` got
a typed twin, `src/telegram/transport/telegram-settings.ts`, and dropped out,
and `quiet-hours.js` dropped out with it, because `telegram-settings.js` was
its last importer on that path. `news-settings.js` is still reached through the
other legacy modules listed above.

**Re-measured 2026-12-25, after porting the usage dashboard text:** twenty-six
legacy modules, counted by the same rule. `telegram-stats.js` got a typed twin,
`src/usage/usage-dashboard-text.ts`, and dropped out. `/stats` and
`npm run usage:dashboard` were its only typed importers.

**Re-measured 2026-12-25, after porting the PostgreSQL pool factory:**
twenty-five legacy modules, counted by the same rule. `database.js` got a typed
twin, `src/database/database-client.ts`, and dropped out. `DatabaseModule` was
its only typed importer.

**Re-measured 2026-12-25, after porting the curation schemas:** twenty-four
legacy modules, counted by the same rule. `news-curation.js` dropped out. Its
logic already had a typed version in `src/research/curation/evidence-curation.engine.ts`;
only its two schemas were still imported, by `src/research/research-ai-adapter.ts`,
and they now live in `src/research/curation/news-curation-schema.ts`.

**Re-measured 2026-12-25, after porting the story deduplication schemas:**
twenty-three legacy modules, counted by the same rule. `story-deduplication.js`
dropped out. Its logic already had a typed version in
`src/research/curation/evidence-curation.engine.ts`; only its two schemas were
still imported, by `src/research/research-ai-adapter.ts`, and they now live in
`src/research/curation/story-deduplication-schema.ts`.

**Re-measured 2026-12-26, after porting the URL helpers of the feed module:**
twenty-one legacy modules, counted by the same rule. `feed.js` dropped out, and
`safe-fetch.js` with it, because `feed.js` was its last importer on that path.
Reading feeds already had a typed version in
`src/research/source-acquisition.gateway.ts`; only the address check, the
canonical URL and the text hash were still imported, by
`src/research/typed-research-execution.gateway.ts` and
`src/composition/sources-cli.ts`. They now live in `src/research/public-url.ts`,
and the source acquisition gateway uses them instead of its own copy.

**Re-measured 2026-12-26, after porting the `/status` screen:** nineteen legacy
modules, counted by the same rule. `telegram-status.js` got a typed twin,
`src/telegram/transport/telegram-status.ts`, and dropped out, and
`ai-provider.js` with it, because `telegram-status.js` was its last importer on
that path. Recording usage and naming a provider error already had typed
versions in `src/telemetry/`, and the twin uses those.

**Re-measured 2026-12-26, after porting the excluded-topic classification:**
eighteen legacy modules, counted by the same rule. `excluded-topic-policy.js`
dropped out. Screening found articles already had a typed version in
`src/research/excluded-topic-policy.ts`; only the question and the answer schemas
were still imported, by the check before publishing. They now live in
`src/settings/domain/excluded-topic-classification.ts`, and research uses them
instead of its own copy. `excluded-topics.js` is still reached, through
`news-settings.js`.

**Re-measured 2026-12-26, after porting the start-up polling check:** seventeen
legacy modules, counted by the same rule. `telegram-polling.js` dropped out. The
polling loop already had a typed version in `src/telegram/telegram-polling-worker.ts`;
only reading the update mode and the webhook check at start-up were still
imported, by `src/composition/runtime-entry.ts`. They now live in
`src/telegram/transport/telegram-polling-mode.ts`.

**Re-measured 2026-12-26, after porting the `/labs` screen:** sixteen legacy
modules, counted by the same rule. `telegram-labs.js` got a typed twin,
`src/telegram/transport/telegram-labs.ts`, and dropped out.

**Re-measured 2026-12-26, after porting the editor configuration:** still
sixteen legacy modules, counted by the same rule. No typed file imports
`editor.js` any more: reading `NEWS_EDITOR_KEY` and `NEWS_EDITOR_NAME` now lives
in `src/editorial/news-editor.ts`. The module is still reached through
`draft.js`, which adds the byline with it, and drops out when `draft.js` does.

**Re-measured 2026-12-26, after switching usage recording to its typed twin:**
still sixteen legacy modules, counted by the same rule. No typed file imports
`ai-usage.js` any more: its twin, `src/telemetry/ai-usage.adapters.ts`, already
existed and now also serves research, article content and corroboration search.
The module is still reached through the old providers, `draft.js` and
`editorial-enrichment.js`, and drops out when they do.

**Re-measured 2026-12-26, after porting the topic hashtags:** still sixteen
legacy modules, counted by the same rule. No typed file imports
`article-tags.js` any more: writing the hashtag line now lives in
`src/editorial/topic-hashtags.ts`. The module is still reached through
`draft.js`, which writes the same line under the baseline draft, and drops out
when `draft.js` does.

**Re-measured 2026-12-26, after porting the Telegram Bot API caller:** still
sixteen legacy modules, counted by the same rule. No typed file imports
`telegram.js` any more: the caller, its error class, the bot configuration and
the message checks now live in `src/telegram/transport/telegram-bot-api.client.ts`.
The module is still reached through `draft.js` and `editor.js`, which use its
message check, and drops out when they do.

**Re-measured 2026-12-26, after porting the Gemini provider:** fifteen legacy
modules, counted by the same rule. `gemini-provider.js` got a typed twin,
`src/ai/providers/gemini.adapter.ts`, and dropped out. The shapes a web search
has to answer with now live in `src/ai/providers/search-answer-schemas.ts`,
ready for the OpenAI and Exa providers. `ai-news-discovery.js`,
`ai-feed-discovery.js` and `ai-fact-search.js` are still reached through those
two old providers.

**Re-measured 2026-12-26, after porting the OpenAI provider:** thirteen legacy
modules, counted by the same rule. `openai-provider.js` got a typed twin,
`src/ai/providers/openai.adapter.ts`, and dropped out, and
`ai-provider-attempts.js` with it, because `openai-provider.js` was its last
importer on that path.

**Re-measured 2026-12-26, after porting the Exa provider:** ten legacy modules,
counted by the same rule. `exa-provider.js` got a typed twin,
`src/ai/providers/exa.adapter.ts` with its settings in `exa.config.ts`, and
dropped out, and `ai-news-discovery.js` and `ai-feed-discovery.js` with it,
because it was their last importer on that path. `ai-fact-search.js` is still
reached through `editorial-enrichment.js`. The only typed file that still
imports legacy modules is `src/editorial/legacy-editorial-draft.gateway.ts`,
which uses `draft.js` and `editorial-enrichment.js`; the other eight modules are
reached through those two.

**Re-measured 2026-12-26, after porting the similarity measure:** still ten
legacy modules, counted by the same rule. No typed file imports
`editorial-enrichment.js` any more: comparing a rewritten article with its
baseline now lives in `src/editorial/enrichment/editorial-similarity.ts`. The
module is still reached through `draft.js`, and drops out when `draft.js` does.
`draft.js` is the only legacy module that typed code still imports, from
`src/editorial/legacy-editorial-draft.gateway.ts`.

**Re-measured 2026-12-26, after porting the draft validator:** still ten legacy
modules, counted by the same rule. The check that refuses a draft with an
invented source now lives in `src/editorial/enrichment/grounded-draft.ts`, with
the shape of a draft in `src/editorial/telegram-draft.schema.ts`. The gateway
`src/editorial/legacy-editorial-draft.gateway.ts` takes one function from
`draft.js` now, `generateDraft`, which still checks the baseline draft with the
old validator. Porting `generateDraft` brings the count to zero.

**Re-measured 2026-12-26, after porting the baseline draft:** zero legacy
modules, counted by the same rule. `generateDraft` now lives in
`src/editorial/baseline-draft.ts`, without the old editorial pass that the
gateway always switched off. No typed file imports an old JavaScript module, and
`checks/architecture/nestjs-boundaries.ts` now refuses any such import instead
of a list of names. Nothing was deleted: the old runtime is still the rollback.

## Acceptance criteria

- v2.0.0 (or a later 2.x) has run in production for at least 72 hours with no
  rollback, verified from production logs: scheduled runs publishing, quiet
  hours holding, no duplicate publication, no restart loop.
- [x] `legacy-research-execution` and its module are deleted first -- nothing
  imported them, so this was the one removal with no porting behind it.
  Done 2026-09-24.
- Every remaining seam above is ported and removed, one PR per slice, each with
  the differential or seam test that proves the port behaves as the legacy code
  it replaces.
- `src/telegram-bot.js` and the flat `src/*.js` runtime modules are deleted
  only after no typed module imports them, proven by
  `npm run test:architecture` rather than by search.
- The operator commands in `package.json` that still start an old file are ported
  or dropped first: `database:check`, `audit:flush`, `research`,
  `telegram:control`, `telegram:control:container`, `telegram:send` and
  `telegram:smoke`. The deploy notice needs no port:
  `ops/notify-deployment.sh` starts `src/deployment-notification.js` only inside
  older images that lack the typed `src/composition/release-notification-cli.ts`.
- `compose.yaml`'s default, `ops/validate-production-env.sh`,
  `ops/production-runtime.env` and `checks/ops/production-runtime.sh` stop
  offering `src/telegram-bot.js` as a runtime in the same change that removes it.
- The rollback story is rewritten before the last legacy file goes: after this,
  rollback means the previous image, not the previous runtime.

## Constraints

- Nothing here starts before the soak period ends and the owner decides.
- Migrations stay compatible with whatever runtime a rollback could still
  reach, until that runtime is gone from every image that could be rolled
  back to.
- One slice per PR; CI green before merge.

## Rollback

Until the last legacy file is deleted, rollback is `ops/production-runtime.env`
back to `src/telegram-bot.js` and a patch release. After it, rollback is the
previous image tag.

## Blockers

- The soak period: earliest 2026-09-13.
- An explicit go from the owner.
