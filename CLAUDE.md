# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Governance

`AGENTS.md` holds the authoritative engineering process (ticket lifecycle on the GitHub Project, Agent Runs, delegation contract, closure review, release authority). Read it before any state-changing work, plus `docs/current-status.md` for the verified production snapshot. This file covers only the build/test/architecture facts needed to work in the code.

Sources of truth, in order: checked-in code + ordered SQL migrations + tests + git history → the private [GitHub Project](https://github.com/users/ferbert-dev/projects/1) (intent/status) → GitHub pull requests (review/CI/deploy evidence, Agent Runs) → Graphify (derived navigation aid, must be verified against source). Notion is only a copy of the documentation: no tickets, status or Agent Runs go there.

## Token economy (Claude Code)

The owner has small usage limits.

- Answer briefly: lead with the result, no restating the question, no recap of steps.
- The main session (Opus) decides; hand routine work to cheap subagents: `repo-scanner` (scans), `git-runner` (commit and push), `server-inspector` (read-only server checks), `review-responder` (answers Codex review comments), `release-manager` (prepares releases).
- Delegate only multi-step or noisy work. A one-file lookup or a single command is cheaper done directly.
- Keep one model for the whole session: switching models drops the prompt cache.
- Read narrow ranges, not whole files. Details: `docs/claude-code-token-economy.md`.

## Delegating to Codex when the limit runs low

Codex has its own limit and should take implementation work, not only reviews. It runs on the owner's Mac: a cloud session reaches it through a Remote Control session there, or does the work itself if the Mac is not available.

On the Mac, before an implementation task that takes several steps, run `node .claude/scripts/delegate.mjs "<task>"`. It answers `codex` only when plan usage is at 50% or more (`CLAUDE_CODEX_THRESHOLD`) and Jev agrees; the task text then goes to OpenRouter, so never put secrets or personal data in it.

On `codex`: first create or reuse the delegated Agent Run (`AGENTS.md`, "Automatic audit handoff"), then pipe a self-contained brief (ticket title, Agent Run ID, goal, files, tests to run) to `codex exec -s workspace-write -o /tmp/codex-last.md -`, read only that file and the diff, run the tests, then commit and open the PR yourself. Planning and orchestration stay with Claude. A PR that Codex wrote still goes through the review loop below.

## Codex review loop

After opening a pull request:

1. Comment `@codex review` on it (or, if GitHub review is not connected, run `codex review --base origin/main -c model="gpt-6.3-astra" -c model_reasoning_effort="medium"` on the owner's Mac).
   If Codex cannot review because its limit is used up or it is unavailable, do not wait: run `fallback-reviewer` (Opus 5.6) on the head SHA. It counts as that round's review, within the same limit of three.
   A review that was not posted by Codex on the PR is recorded there by the main session: reviewer, round, SHA, findings or "no findings", and later how each finding was closed.
2. Give the PR number and round to `review-responder`; fix what it accepts, push, and request review again. A local or `fallback-reviewer` review posts nothing on the PR, so pass it the full review output and the reviewed SHA too; those findings are open until each is fixed or answered.
3. Never more than 3 rounds (owner, 2026-12-23), fixes included: fewer is better, and a clean first round ends it. Never start a fourth.
4. Still disputed after round 3: stop and send the owner, in Russian, each point with Codex's view, Claude's view and a recommendation. The owner decides.

**Merging (owner's standing permission, 2026-12-23).** Squash-merge into `main` without asking when all of these hold:

- Codex, or `fallback-reviewer` when Codex could not, reviewed the current head commit and no finding is open or disputed. A review that hit a limit or was cut off does not count.
- CI is green on that commit and there is no conflict.

One exception (owner, 2026-12-23): after a complete round 3, when every finding is fixed or answered, none is disputed, CI is green on the head, there is no conflict, and the only commits since the reviewed SHA are those fixes, merge without another review.

Merge that exact commit: `gh pr merge --squash --match-head-commit <sha>`, or `-f sha=<sha>` on the merge API. If the head has moved since you checked these conditions, check them again; outside the exception above, that means another review.

Otherwise do not merge.

**Releasing (owner's standing permission, 2026-12-23).** `release-manager` may decide on a release, tag it and deploy without asking, then reports the version and changes to the owner in Russian. It stops and asks when CI is not green, a finding is open, the deploy fails, or a release carries a database migration that cannot be rolled back.

**Calling the owner.** Work without them. Call them only when: Codex and Claude still disagree after round 3; a deploy fails or production stops publishing and the automatic rollback did not restore it; a step would lose data or cannot be rolled back; or access, a secret or payment is needed. Otherwise report the result and go on.

## Commands

Node >= 22 (`type: module` throughout; no bundler).

```bash
npm test                       # node --test — legacy JS unit tests under test/
node --test test/publish.test.js                    # single legacy test file
node --test --test-name-pattern "publishes" test/publish.test.js

npm run typecheck              # tsc --noEmit over src/, checks/, scripts/
npm run build:nest             # tsc -p tsconfig.build.json → dist/ (emits src/**/*.{ts,js})

npm run test:persistence       # tsx --test checks/persistence/*.ts   (Nest persistence modules, mocked pg)
npm run test:application       # tsx --test checks/application/*.ts   (application services, fake ports)
npm run test:architecture      # tsx --test checks/architecture/*.ts  (layering rules — see below)
npm run test:runtime           # tsx --test checks/runtime/*.ts       (coordinator, worker tokens, readiness)
npm run test:ops               # checks/ops/*.sh — integration-stage deploy guards (needs docker compose)

npm run test:e2e               # local end-to-end: disposable PostgreSQL + the whole /news flow, faked AI/feeds/Telegram
npm run test:e2e:up            # start the rig only (own compose project, own volume, 127.0.0.1:55499)
npm run test:e2e:run           # run checks/e2e/*.ts against a rig that is already up
npm run test:e2e:down          # remove the rig AND its volume
npm run test:drizzle           # Drizzle schema snapshot
npm run test:drizzle:sources   # Drizzle sources repository
npm run test:nest:build        # build:nest, then run every checks/emitted-*.mjs against dist/

docker build -t telegram-news-agent:local .                     # also compiles dist/ in a build stage
docker compose -f compose.yaml -f compose.nest.yaml up -d bot    # run the NestJS runtime instead of legacy
ops/deploy-integration.sh --check-only                           # integration preflight: guards only, starts nothing
ops/check-provider-credentials.sh                                # ask each AI provider whether it accepts the key in the sops file
#   needs POSTGRES_PASSWORD, POSTGRES_APP_PASSWORD and a .env.production, like every other compose recipe here

tsx --test checks/persistence/database-module.ts    # single TypeScript check
tsx --test checks/runtime/runtime-lifecycle.ts      # single runtime check
```

Database-backed checks require a real PostgreSQL and are opt-in:

```bash
npm run test:integration                 # RUN_DATABASE_INTEGRATION=1 node --test test/integration/*.test.js
npm run test:integration:drizzle         # RUN_DATABASE_INTEGRATION=1 tsx --test checks/integration/*.ts
DATABASE_URL=postgresql://... npm run database:status
DATABASE_URL=postgresql://... npm run database:drift     # SQL migrations vs Drizzle snapshot
npm run database:contract                                # clean PostgreSQL 17 contract inventory
npm run database:new -- describe_the_change              # scaffold a new ordered migration
npm run database:migrate                                 # apply db/migrations/*.sql (checksum-tracked)
```

They read `DATABASE_TEST_URL ?? DATABASE_URL` and self-skip when `RUN_DATABASE_INTEGRATION` is unset, so a green `npm test` does **not** mean persistence was exercised.

`checks/e2e/` is a separate suite with its own rig (`checks/e2e/support/news-rig.ts`, `compose.e2e.yaml`, `ops/e2e.sh`) and is deliberately **outside** the `checks/integration/*.ts` glob that CI runs. `news-end-to-end.ts` is the happy path; `news-failure-paths.ts` drives the ways the flow breaks — a content provider over quota, a search that throws, a dead feed, a blocked topic, an ungrounded draft — because that is where every integration failure has actually been. The runner is pinned to `--test-concurrency=1`: the news queue hands out one job at a time across the whole database, so parallel test files leave one file's worker claiming nothing and every scenario in it failing for a reason that has nothing to do with the code. It exercises the whole `/news` flow — enqueue, worker, research, editorial, checkpoint, delivery — against real PostgreSQL with the HTTP transport, the AI provider and the Telegram send faked, so a full run costs nothing. Migrations there run as `telegram_news_app`, matching CI and production: several tables have RLS enabled with no permissive policy, so access depends on table ownership, and migrating as `postgres` locks the app role out of its own schema.

To get a local PostgreSQL for them, `compose.test.yaml` overlays a loopback port onto the compose `db` service (`compose.yaml` requires `POSTGRES_PASSWORD` and `POSTGRES_APP_PASSWORD` to be set or it refuses to start):

```bash
docker compose -f compose.yaml -f compose.test.yaml up -d db
docker compose -f compose.yaml -f compose.test.yaml run --rm migrate
DATABASE_TEST_URL=postgresql://telegram_news_app:$POSTGRES_APP_PASSWORD@127.0.0.1:55432/telegram_news \
  npm run test:integration:drizzle
```

Building and releasing are separate events. A merge to `main` (or a push to a
`release/**` branch) runs the full gate and publishes an immutable
`ghcr.io/…:<sha>` image, and **deploys nothing**. Production is deployed by
pushing a `vMAJOR.MINOR.PATCH` tag on a `release/*` snapshot branch: the release
job retags the image that was already built and tested for that exact commit —
it never rebuilds — and refuses a tag that is not on a release branch, whose
image does not exist (proof the gate never passed), or whose version disagrees
with `package.json`.

CI runs this gate order on a push to `main` or `release/**`: `npm test` → `typecheck` → `test:drizzle` → `test:drizzle:sources` → `test:persistence` → `test:application` → `test:architecture` → `test:runtime` → `test:nest:build` → Docker image build → clean-database migrations (applied twice, to prove idempotency) + `database:status --require-applied` + `database:contract` + `database:drift` + both integration suites → image push. The SSH deploy with automatic rollback on failure runs on the tag, not here.

The release gate lives in `ops/lib/deploy-gate.sh` and reads **health**: three consecutive checks that the container is running, has never restarted, and reports `healthy`, then `ops/verify-production-runtime.sh`. `compose.yaml` declares an entrypoint-aware healthcheck for the bot — the typed runtime runs the readiness probe, the legacy runtime exits 0 because it is the frozen rollback and has no readiness contract. A container reporting **no** healthcheck is refused rather than waved through, since compose declares one for both runtimes and `none` means the definition was lost.

The gate is extracted into its own file so `checks/ops/deploy-gate.sh` can drive it into every refusal, and because the deployment bundle installs each `ops/` script by name, that suite also asserts every path `deploy.sh` sources is in the bundle — a file it reads but nobody installs fails on the server and nowhere else.

Operator CLIs (all load `.env`): `npm run pipeline:run`, `npm run drafts -- list|preview|approve|publish|reconcile-sent|reconcile-not-sent`, `npm run sources -- list|add|disable|enable`, `npm run research`, `npm run telegram:check|control|smoke|send`, `npm run audit:flush`, `npm run usage:dashboard`. `pipeline:run`, `drafts`, `sources`, `usage:dashboard` and `telegram:check` are typed: they build first and run from `dist/`; the others still start frozen `src/*.js`.


## The integration stage is for tests only

The Oracle host also carries an integration stage (`telegram-news-agent-int`: its
own bot, channel, database and AI keys). **Bring it up for a test and stop it when
the test is done. Never leave it running beside production** -- not overnight, not
between sessions. This is a standing rule from the repository owner.

The reason is memory. The host has 952 MiB. With production on the NestJS runtime
the stage fits with about 11 MiB to spare while production is idle, and the
production bot grows by roughly 75 MiB during a run. A stage left up squeezes
production.

```bash
gh workflow run deploy.yml -f operation=deploy-integration --ref main   # working branches are refused
gh workflow run deploy.yml -f operation=stop-integration --ref main
```

Stopping is `down` without `-v`: the stage's database volume survives, so the next
deploy resumes with its data. Do not schedule recurring jobs against the stage.
The procedure is in `docs/integration-stage.md`.

## Architecture

**The legacy JS runtime is frozen. All new work goes in TypeScript.**

This is a standing instruction from the repository owner, and it overrides the
temptation to make a one-line change where the code happens to live today.

- Do **not** add features, change behaviour, tune constants, or "improve"
  anything under `src/*.js`. Not a new provider, not a new scoring weight, not
  a new tier.
- Legacy is frozen because it *is* the rollback. Every change to it is a change
  to the thing that has to still work when the new runtime does not — which is
  exactly what makes it worthless as a rollback.
- Bug fixes to legacy are the narrow exception, and only for a defect that is
  hurting production right now.
- When new behaviour belongs to logic that currently lives in a legacy module,
  the work is to **port that slice to TypeScript first**, then change it there
  — not to edit the JS and let both runtimes inherit it.
- Shared, runtime-neutral infrastructure is not "legacy": ordered SQL
  migrations, compose files, `ops/` scripts and CI workflows are edited as
  normal.

Deleting `src/*.js` is still forbidden (see below) — frozen means untouched,
not removed.

Two runtimes coexist by design, and this is the single most important fact about the repo:

- **Legacy JS (the rollback).** `src/telegram-bot.js` was the production entrypoint until v2.0.0 and stays in the image, unstarted, as the rollback. It wires flat `src/*.js` modules — `news-repository.js`, `pipeline.js`, `draft.js`, `publish.js`, `telegram-control.js`, `telegram-polling.js`, `news-scheduler.js`, `notion-audit.js`, `ai-provider.js` — against a raw `pg` pool.
- **NestJS TS (production from v2.0.0).** `src/<domain>/` directories hold a standalone Nest application context. Slices land one vertical at a time and are deliberately **not** imported by the legacy entrypoint until an explicit cutover ticket. `checks/architecture/nestjs-boundaries.ts` asserts that unwiring — e.g. `telegram-bot.js`/`telegram-polling.js` must not mention `telegram-control-application`.

The `Dockerfile` builds `dist/` in a separate `build` stage and ships it beside `src/`, so one image carries both runtimes. `compose.yaml` runs `node ${BOT_ENTRYPOINT:-src/telegram-bot.js}`, and production's value is authored in `ops/production-runtime.env`: the deploy job appends that line to the environment it decrypts from SOPS, and `deploy.sh` snapshots and restores the result, so a failed release rolls the runtime back with everything else. **From v2.0.0 production runs `dist/composition/runtime-entry.js`.** The switch is not in SOPS because it is not a secret and only CI holds the production key; the deploy refuses a release that defines it in both places.

`docs/nestjs-cutover-readiness.md` records what has and has not been verified about the NestJS runtime; `docs/nestjs-cutover-runbook.md` is the release and rollback procedure. The legacy JS runtime stays in the repository and in the image through cutover and at least one stable release afterwards — it *is* the rollback. Do not delete `src/*.js`, including `research.js`, on the grounds that a typed replacement exists. The runtime the container starts is `BOT_ENTRYPOINT`, authored in `ops/production-runtime.env` and applied at the next tag release -- a merge to `main` deploys nothing. It lives in the environment rather than in `compose.yaml` because `ops/deploy.sh` restores the environment file on rollback but not the compose file.

Keep the legacy path working. Do not "clean up" a legacy module by pointing it at the Nest layer.

### Nest layering

```
DatabaseModule (PG_POOL, DRIZZLE_DB, DATABASE_LIFECYCLE)
  └─ <domain>-persistence.module.ts   → typed Drizzle repositories in src/database/repositories/
       └─ <domain>-application.module.ts (src/<domain>/application/*.use-case.ts, *.service.ts)
            └─ transport (src/telegram/transport/) and src/runtime/
  └─ persistence-facade.module.ts     → LegacyPersistenceFacade, the NewsRepository-shaped
                                        compatibility surface composed of the persistence modules only
```

Persistence domains: `catalog`, `research`, `editorial`, `story-deduplication`, `settings`, `telegram`, `operations`, `scheduler`, `usage`. Table ownership per domain is in `docs/nestjs-drizzle-migration-blueprint.md`. Repositories never call each other; application services coordinate them.

Cross-cutting modules that are not persistence slices:

- `src/ai/` — provider-neutral `AiProviderPort` (`generateStructured`, `searchNews`, `searchFeeds`, `searchFact`) plus adapters and fallback composition. Application code depends on the port, never on `openai`/`@google/genai`/Exa SDKs.
- `src/telemetry/` — adapters translating provider responses into usage-ledger and provider-attempt writes.
- `src/runtime/` — `runtime-bootstrap.ts` / `runtime-module.ts` / `runtime-coordinator.ts`: the standalone application context, worker start/stop ordering, signal handling, and graceful shutdown.

### Boundary rules (enforced by `npm run test:architecture`)

- Application-layer files (`**/application/**`, `*-application*.ts`, `*.service.ts`, `*.use-case.ts`) must not import `pg`, `drizzle-orm`, `src/database/*`, `news-repository`, legacy `pipeline`/`draft`/`publish`/`publication-recovery`/`notion-audit`, provider SDKs (`openai`, `@google/genai`, `*-provider`), telegram transport, `node:http(s)`, `axios`, `undici`, or call `fetch(` at all. Infrastructure enters through injected ports.
- Persistence modules must not import application or transport code, and each must export the exact class name the check expects.
- Nest module imports must be acyclic and must never use `forwardRef`.
- No `@nestjs/platform-*`, no `NestFactory.create(`, no `.listen(` anywhere — this is a standalone context, not an HTTP server.
- `runtime-coordinator.ts` must not touch `process.exit`, `process.exitCode`, or `process.on/off`; signal handling and exit escalation live in `runtime-module.ts` and `runtime-bootstrap.ts`. The default stop grace must stay below the compose `stop_grace_period: 45s`.

Adding a slice usually means editing this check too — it encodes the intended shape, so update it deliberately rather than loosening an assertion to make a build pass.

### Code conventions

- TypeScript is `NodeNext`/`strict`: relative imports carry the `.js` extension even when the file is `.ts`.
- DI uses `Symbol` tokens in `*.tokens.ts` and port interfaces in `*.contracts.ts`; providers are `useFactory`/`inject` with those tokens, not class-type injection across module boundaries.
- `legacy-*.gateway.ts` + `legacy-*.module.ts` are the sanctioned adapters that let a Nest use-case reach a legacy JS module through a narrow, typed port. They are the only place that seam belongs.
- Row → domain translation lives in `*-row-mappers.ts`. Legacy snake_case DTO shapes, bigint parsing (`pg` INT8 → number), timestamp and null semantics, and error codes are preserved deliberately; changing them needs an explicit cutover ticket.
- `checks/emitted-*.mjs` boot the compiled `dist/` output, so decorator metadata and DI must survive `tsc` emit — not just `tsx`.

## Database invariants

- `db/migrations/*.sql` (timestamp-ordered, checksum-tracked in `schema_migrations`) is the authoritative schema history. Never edit an applied migration; add a forward one.
- Drizzle schema (`src/database/schema/`) is a typed snapshot for repositories and drift detection. Parity there does **not** prove function bodies, grants, RLS, indexes, defaults, or checks — verify those against SQL.
- Locks, leases, `SKIP LOCKED`, optimistic-version and token-CAS updates, multi-table publication, review, scheduling, and audit-queue transitions stay inside atomic PostgreSQL functions unless an independently reviewed replacement proves equivalence.
- One shared pool, one Drizzle provider, one runtime coordinator owning shutdown; do not close the pool before polling and scheduling stop.
- No production dual writes. Compare old/new mutation behavior on isolated integration fixtures only.

## Behavior that must be preserved

Manual `/news`, manual Publish, idempotent per-draft publication (an uncertain Telegram response leaves the draft in `publishing` for manual reconciliation — never blind retry), 22:00–08:00 `Europe/Madrid` quiet-hours checkpoint recovery, a record of every scheduled run in `management.agent_runs` that never blocks publishing (Notion is no longer written by the typed runtime; only the frozen legacy runtime still does), feeds-first research with paid search reserved for bounded recovery, and per-provider usage accounting. `docs/architecture.md` and the README describe the intended pipeline in detail.

## Verifying an external API

Do not write an integration from memory of how an API "usually" works. Read the
vendor's own reference, and where the answer is cheap to observe, observe it.

This is not a style preference. An Exa credential probe in `ops/` was written
with the wrong header and the wrong HTTP method, and it reported the resulting
404 as a rejected API key — sending someone to rotate a key that was fine. The
OpenRouter adapter was written the other way: base URL, auth header,
`response_format` shape, `provider.require_parameters` semantics and the
`usage` field names were each read from the reference first, the model list was
queried live rather than guessed, and `GET /api/v1/key` was confirmed to return
401 for an invalid key before being used as a probe.

If a Context7 (or equivalent documentation) MCP connector is attached, use it
first — it is the fastest path to a current reference. It is **not** attached by
default; when it is absent, fall back to the vendor's published reference and to
unauthenticated live calls that cost nothing.

## How a task starts

The first two steps are not optional.

1. **Branch from a freshly fetched `origin/main`:**
   `git fetch origin && git switch -c codex/<short-name> origin/main`. Not from
   whatever happens to be checked out -- a branch cut from a stale local main
   carries unrelated work into the review.
2. **Rebuild the code graph:** `graphify extract . --code-only`. About four
   seconds, incremental. A `PostToolUse` hook does this automatically whenever a
   branch is created with `git switch -c` or `git checkout -b` and reports what
   it wrote; if that report does not appear, run the extract by hand.
3. **Ask the graph before grepping:** `graphify query "<question>" --budget 1400`,
   then open the narrow paths it returns.

The third step is there because of a specific failure. A grep for `.js` imports
was used to count how many legacy modules the typed runtime still reaches, and
answered five. The real number is thirty. Under `NodeNext` a TypeScript file
imports another TypeScript file with a `.js` specifier, so that grep mostly
finds typed code importing typed code; a seam is real only when the resolved
path has no `.ts` twin. The wrong number reached the README before anyone
noticed.

## Graphify

`graphify-out/` is a persistent, AST-derived, code-only knowledge graph (no LLM tokens). For codebase questions run `graphify query "<question>" --budget 1400` first, then open the narrow paths it returns; `graphify path`, `explain`, and `affected` cover relationships. After changing code run `graphify extract . --code-only` — **not** the generic `graphify update .`, which would pull Markdown into the graph. Verify migration-critical findings against `rg`, SQL, and tests.

`graph.json`, `GRAPH_REPORT.md`, `manifest.json`, and `.graphify_analysis.json` are generated and gitignored, so a rebuild produces no diff and a fresh clone has no graph until someone runs the extract. The curated `graphify-out/memory/` and `reflections/` files stay tracked — those are saved query outcomes, not regenerated output. (`AGENTS.md` still says dirty graph files are expected; that line predates this change.)

## The article template

`docs/article-template.md` is the checked-in source for the shape every
published post takes: headline, then four paragraphs — hook and what happened,
the detail, why it matters, what is unknown — a signature the pipeline appends,
and **exactly one** source link, never in the prose. Other outlets supply detail
and are never named or linked; their per-claim attribution stays in
`reviewer_notes.editorial_enrichment.evidence_map`, which is recorded and not
published.

`src/editorial/enrichment/editorial-enrichment.service.ts` asks the model for
that shape. If the two disagree, the document is the intent and the prompt is
the bug.

## README synchronization

Update `README.md` in the same change when verified work materially changes capabilities, architecture, setup, operation, deployment, safety boundaries, or the contributor workflow. Skip it for internal refactors with no externally visible effect.

## Worktrees

`.worktrees/` and past `/private/tmp/telegram-news-agent-*` paths hold many per-ticket worktrees, and stale entries accumulate. If a `git checkout` fails with "already used by worktree" pointing at a directory that no longer exists, `git worktree prune` clears the stale record without touching branches.
