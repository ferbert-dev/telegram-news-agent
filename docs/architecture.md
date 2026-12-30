# Architecture

## Initial System

```text
Telegram channel
  <- Telegram Bot API
  <- Bot server
  <- Content pipeline
  <- News sources / curated input
```

## Components

### Bot Server

Receives commands or scheduled jobs, prepares channel posts, and sends messages through Telegram Bot API.

### Content Pipeline

Collects, normalizes, summarizes, and formats candidate news items.

```text
PostgreSQL topic/source registry
  -> active RSS/Atom feeds + GDELT
  -> normalize and refuse titles that name an excluded topic (no AI)
  -> deduplicate and rank
  -> with an exclusion on: classify the best-ranked, at most 24 AI requests
  -> tool-free AI editorial curation
  -> direct article extraction
  -> recheck selected full evidence against excluded topics
  -> plan of up to five facts to look up, one Exa search each
  -> grounded draft from the article and the sources found
  -> optional editorial enrichment
  -> validate every claim's source against the evidence supplied
  -> enriched grounded draft or unchanged baseline fallback

No fresh candidates
  -> cooldown-protected provider search for RSS/Atom endpoints
  -> validate XML and save working sources in PostgreSQL
  -> emergency one-call article search only if still empty
```

Each source stores success/failure timestamps, a consecutive-failure counter,
and an optional quarantine deadline. Source discovery state is keyed by the
normalized topic set so repeated empty runs cannot repeatedly incur search-tool
costs. Automatically discovered sources are additive and can be disabled by an
operator; the pipeline never deletes them automatically.

### Refused Drafts

A draft that breaks a rule is asked for once more, with the broken rule and the
count in the question. When both answers are refused, the article is set aside
for good and the same run goes on with the next ranked one, at most three
articles in all. A run that found news and could not draft any of it fails with
`draft_validation_failed`; it does not report a day without news.
This holds for one attempt: a `/news` job that refused an article and then failed
for a passing reason, such as an AI outage, is retried without that article.

### Editorial Research

The optional editorial pass starts from the already grounded draft and source
evidence. It may identify one material missing fact, but it cannot browse
unboundedly. The provider-neutral `searchFact` contract permits at most three
sequential search attempts per article. Exa retrieves up to five candidate
pages per call and returns at most one accepted fact from each call. A later
search is allowed only after the prior fact is present in a valid regenerated
draft and evidence map.

Exa evidence is fail-closed. The adapter accepts only a direct HTTP source from
a conservatively classified government, academic, official, or reputable-news
domain, and it copies an exact Exa highlight rather than generating a factual
paraphrase. The existing editorial evidence map validates the final claims. If
search is capped, unavailable, weak, duplicated, or omitted by regeneration,
the last fully grounded draft remains publishable and no further search is
attempted. A similarity retry must retain every accepted supplemental source.
OpenAI or Gemini still performs structured editorial generation; Exa only
supplies retrieval evidence. When Exa is configured, its fact-search operation
is fail-closed and never falls through to a paid OpenAI or Gemini web search
after an Exa error or daily-cap rejection.

### Story Deduplication

Cross-run story memory compares a candidate with a bounded window of prior
publications. Deterministic fingerprints and token similarity avoid unnecessary
AI calls; only an ambiguous shortlist receives one tool-free structured
semantic comparison. Decisions distinguish duplicate coverage from a material
follow-up and are persisted for audit. The final PostgreSQL publication claim
reserves `(channel, story fingerprint)`, so manual, automatic, scheduler and
recovery paths share the same race-safe veto. See
[story-deduplication.md](story-deduplication.md).

### Scheduler

Runs inside the polling bot process, but stores all durable state in PostgreSQL.
`news_bot_settings.next_run_at` identifies due work; an atomic database claim
fences concurrent workers and stale claims can be recovered after a crash. A
run takes one immutable settings snapshot, including excluded-topic codes and
their settings-version provenance, and advances the next due time only
after recording the outcome. Automatic mode checkpoints its draft before the
external Telegram send and resumes that draft idempotently after a crash.
An enabled 22:00–08:00 `Europe/Madrid` night pause moves due rows to the next
local 08:00. In-process checks fence both research startup and Telegram
delivery; a draft completed after 22:00 remains attached to the same occurrence
for morning recovery. Ambiguous sends pause recurrence until an operator
reconciles the publication.

### Review Gate

The per-channel policy is either `manual` or `automatic`. Manual mode creates a
private, message-bound review session and suppresses new scheduled drafts while
one is pending. Automatic mode still uses the idempotent publication state
machine and must be confirmed explicitly in Telegram settings.

The additive NestJS editorial application boundary keeps grounded generation,
publication delivery, current settings, and excluded-topic evaluation behind
Symbol ports. It evaluates the exact outbound draft body before the policy-aware
settings-version and body-hash CAS claim; stale settings trigger at most one
settings refresh and reclassification, and only an allowed result may reach the
outbound gateway. A pre-send block, uncertain result, or policy error atomically
persists a sanitized policy block and rejects the draft/article, with zero
gateway sends. This module remains additive and unwired into the legacy
production send paths, so it does not itself claim runtime enforcement.

Manual `/news` has an opt-in PostgreSQL-backed background boundary. The polling
handler validates authorization and freezes the settings snapshot, then
atomically enqueues under the claimed Telegram update before acknowledging the
admin. A separate finite worker owns exactly one execution or delivery claim at
a time. It runs the existing checkpointed workflow with the original update ID,
persists `review_ready`, `published`, `no_candidates`, or
`blocked_by_policy`, and only then performs the private admin delivery. An
execution failure that exhausts its retry budget is persisted as a sanitized
`failed` outcome and follows the same retryable admin-delivery phase. Stale
claims are recoverable; execution and delivery attempt budgets are independent,
and delivery recovery cannot rerun research or resend an idempotently published
channel article. The global pipeline lease continues to serialize manual and
scheduled research. `TELEGRAM_NEWS_JOB_MODE=off` is exact legacy routing and is
the deployment rollback switch; job rows are retained as audit/recovery state.
The additive NestJS Telegram application uses the same acceptance contract:
its `/news` use case freezes settings and enqueues with the active update claim
token, then renders `research_queued` or `already_running`; it never performs
research or publication inline with the control update.

### Configuration

Administrators use native Telegram inline keyboards rather than a Mini App.
This keeps the control plane private, avoids a new public HTTP service, and
allows every mutation to be re-authorized and guarded by an optimistic settings
version. PostgreSQL stores language, preset/custom topics, review chat,
publication policy, interval, night-pause state, and schedule state.
Excluded-topic codes are a bounded taxonomy rather than free-form instructions.
Their dedicated optimistic-CAS mutation keeps all existing settings function
signatures compatible; an empty array is an explicit incident kill switch.
The settings UI describes this as a preference. When codes are configured,
every acquisition path goes through one policy
(`src/research/excluded-topic-policy.ts`). Unmistakable current conflict-event
titles are blocked without AI, on everything that was found. The rest is
ranked without AI, articles used by earlier runs are left out, and the
provider-neutral structured classifier is asked about one article at a time,
best first and publishers in turn, until twelve are allowed. One search window
may spend at most 24 provider requests and two minutes on this, and fallbacks,
SDK retries and all acquisition stages count towards the same limit. An
article that was not classified goes no further, and only counts are logged.
Articles a model judged and blocked are remembered in memory, so the wider
window and later runs go on below them. If nothing is allowed because the AI
did not answer for most of them, or it does not answer at the full-text check,
no article is rejected and the run fails with
`excluded_topic_check_unavailable` instead of ending as a day without news.
`main_subject`, `uncertain`, malformed output, and
provider exhaustion are ineligible; `incidental` and `unrelated` remain
eligible. Tool-free curation receives only eligible IDs and cannot introduce a
new one. The selected full extracted evidence, or the persisted source summary
fallback, is rechecked before drafting; a blocked article is rejected with
sanitized policy metadata and the next ranked candidate is attempted. Provider
usage returned by a completed structured response is recorded in the existing
ledger, including responses rejected for invalid curation IDs. A provider
attempt that throws before exposing usage cannot be reconstructed or recorded,
so a failed first fallback attempt may be absent from the ledger. Policy audit
data contains counts, codes, stages, prompt version, and bounded provider/model
identifiers, never article/provider payload text or URLs. When every acquired
candidate or every selected evidence item is blocked, the existing search run
is durably completed with zero results and sanitized `no_candidates` policy
metadata before the domain outcome is returned to the scheduler/manual search.
The checked-in final publication slice reclassifies the exact UTF-8 outbound
body at the common approved-draft boundary before acquiring a publication
claim. A version-CAS ties the allow decision to current settings; one bounded
settings refresh and reclassification is permitted. `main_subject`,
`uncertain`, malformed output, and provider failure atomically reject the
draft/article and append a sanitized, idempotent policy block containing only
the exact body SHA-256 and bounded policy metadata. Automatic, scheduled,
manual-review, and drafts-CLI news sends converge through this boundary;
admin/status/preview messages are intentionally not news publications. The
former `telegram:send --send` escape hatch is disabled because it had no
durable claim, receipt, or ambiguous-send reconciliation; the command remains
an offline preview tool. Scheduled recovery permits a policy-rejected draft to
re-enter the common publisher only so its durable block can be replayed as the
terminal `already_blocked` outcome without a Telegram send. An
empty exclusion array bypasses the classifier and block audit exactly. This is
repository/integration state, not evidence of production deployment.

Operational rollback is application-image-first because the migration is
additive and retains the old one- and two-argument publication-claim overloads
for the N-1 image. If immediate behavior parity is needed before an image
rollback, setting the exclusion-code array to `[]` skips discovery and final
classifier calls, policy usage events, and block audits. Provider-only search
also retains its byte-equivalent legacy system instruction and JSON payload,
with no `excludedTopics` field. Manual approval remains required where already
configured; the new final veto only adds a terminal safety outcome before a
news send.

The owner's `/panel` is another view of the same configuration. Its repository
(`src/telegram/telegram-panel-repository.ts`) only reads: review sessions,
drafts, published posts and `management.events`. Every write goes through the
settings, news and review use cases that own those tables.

### Database access

SQL migrations remain the executable source of truth. A modular Drizzle schema
mirrors the database and supplies TypeScript types for the gradual repository
and NestJS migration. The production runtime still uses the current `pg`
repositories during the foundation slice; CI migrates a clean PostgreSQL
database and rejects structural drift. The detailed boundaries and rollout
order are in [database-migration.md](database-migration.md).

## First Technical Decision

Use polling for local development unless deployment requires webhook behavior immediately.

Polling is simpler to run locally. Webhooks are better for production because Telegram pushes updates to the server.

## The NestJS module structure

From v2.0.0 production runs the typed NestJS runtime; the legacy JavaScript
runtime ships in the same image as the rollback. The runtime is a standalone
Nest application context -- no HTTP server -- composed from 29 modules. The
picture of one run through it is at the top of the [README](../README.md).

The graph is acyclic by rule and checked by `npm run test:architecture`: no
`forwardRef`, no module imported by something it imports.

```text
composition/runtime-entry.ts            boots the standalone context; owns signals and shutdown
  |
  +-- NewsAgentModule                   the composition root -- imports exactly these ten
  |     ai-providers . database . editorial-application . editorial-persistence
  |     operations-application . persistence-facade . scheduler-application
  |     telegram-control-application . telegram-persistence . typed-research-execution
  |
  +-- RuntimeModule                     starts four workers, stops them in reverse order
        telegram-polling -> news-scheduler -> telegram-news-jobs -> runtime-health
```

Everything below hangs off one database module, in four layers. A module may
only depend downwards.

```text
LAYER 3   transport and runtime               src/telegram/transport . src/runtime
              ^
LAYER 2   application                         services and use-cases; ports in,
          catalog . editorial . operations    no pg, no drizzle, no provider SDK,
          research . scheduler . settings     no fetch -- infrastructure arrives
          telegram-control . usage            through injected Symbol tokens
              ^
LAYER 1   persistence, one per table group    typed Drizzle repositories;
          catalog . editorial . operations    repositories never call each other,
          research . scheduler . settings     application services coordinate them
          story-deduplication . telegram . usage
              ^
LAYER 0   DatabaseModule                      PG_POOL . DRIZZLE_DB . DATABASE_LIFECYCLE
                                              one pool, one Drizzle provider, one owner of shutdown
```

The edges that are not simply "layer 2 on its own layer 1" -- these are the
real cross-domain dependencies, and the reason the check exists:

```text
editorial-application        -> editorial + settings + usage persistence, editorial-integration-events
scheduler-application        -> scheduler + editorial + telegram persistence
telegram-control-application -> telegram + editorial persistence, settings-application
research-application         -> research + catalog + usage persistence
persistence-facade           -> all nine persistence modules (the NewsRepository-shaped
                                compatibility surface; persistence only, never application)
```

Research is composed from four modules rather than one, so the paid path stays
separable from the free one:

```text
typed-research-execution  -> source-acquisition -> catalog + usage persistence
                          -> evidence-curation  -> story-deduplication persistence
                          -> research + catalog + story-deduplication + usage persistence
```

Editorial splits for the same reason. The draft gateway has a dependency the
composition root does not own -- the corroboration budget and its thresholds --
so it is composed as a module and handed to `EditorialApplicationModule` as one,
rather than constructed by hand and passed in as a value:

```text
editorial-application     -> legacy-editorial-draft -> evidence-corroboration
```

### The legacy seams

`legacy-*.gateway.ts` plus its module is the only sanctioned way a typed
use-case reaches a legacy JS module. They are listed here because they are the
surface that has to disappear before `src/*.js` can, and not before.

```text
legacy-editorial-draft        -> none; it uses src/editorial/baseline-draft.ts
legacy-editorial-publication  -> none; it uses src/telegram/transport/telegram-bot-api.client.ts
```

`legacy-research-execution` was one of these seams and has been deleted:
nothing imported it, so removing it needed no port before it.

Since 2026-12-26 no typed file imports an old JavaScript module, and
`npm run test:architecture` refuses a new such import. The two draft and
publication gateways keep their names until the old runtime is removed.
The typed research gateway records
usage through `src/telemetry/ai-usage.adapters.ts`, and the URL helpers it took
from `feed.js` are now in `src/research/public-url.ts`. Research and the
publication check share the typed `src/settings/domain/excluded-topic-classification.ts`
instead of `excluded-topic-policy.js`. `news-settings.js` came off this list in "Port settings and scheduling
helpers to TypeScript": the gateway now reaches the typed twin at
`src/settings/domain/news-settings.ts` instead.

Cross-cutting modules that are not persistence slices: `ai-providers` (the
provider-neutral port and its adapters), `editorial-integration-events`,
and `src/telemetry/` (usage-ledger and
provider-attempt writes).
