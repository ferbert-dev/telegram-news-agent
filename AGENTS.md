# Telegram News Agent engineering instructions

These repository instructions apply to every Codex run started inside this project. Keep this file concise; detailed procedures live in the linked documents.

## Mission and current Epic

- Build and operate a reliable Telegram news service, then migrate it incrementally to typed Drizzle persistence and a modular standalone NestJS runtime.
- Active Epic: Engineer Telegram News Agent into a modular NestJS platform.
- Read `docs/current-status.md`, `docs/engineering-workflow.md`, and the relevant role memory under `agents/memory/` before state-changing work.
- Treat `docs/nestjs-drizzle-migration-blueprint.md` as the migration plan and update it when verified evidence changes.

## Sources of truth

1. Checked-in code, ordered SQL migrations, tests, and Git history define implemented behavior.
2. The private GitHub Project [Telegram News Agent](https://github.com/users/ferbert-dev/projects/1) defines Epics, executable tickets, status, and decisions. See "Task board" below.
3. GitHub pull requests define review, CI, merge, and deployment evidence, and carry the Agent Run records.
   Notion holds only a copy of the documentation. Never read task status from it and never write tickets or Agent Runs to it.
4. Graphify is a derived navigation and impact-analysis aid. Verify critical Graphify claims against source files, SQL, or tests.

Never document assumptions as implemented facts. Never store secrets, tokens, passwords, database URLs, private keys, raw provider responses, or production credentials in Git, GitHub, Notion, Graphify, prompts, or Agent Runs.

## Task board

- Tickets are items of the [GitHub Project](https://github.com/users/ferbert-dev/projects/1) with the fields `Status`, `Priority` (P0 to P3) and `Area`. This repository is public and the board is private, so a ticket stays a draft item. Do not convert it to an issue unless its text is safe for the public.
- One kind of issue is an executable ticket: opened by `ferbert-dev` and labelled `claude`, or opened by `github-actions[bot]` and labelled `bot-error` or `incident`. An issue by anyone else never is, even with a label. It starts an unattended run that follows `.claude/skills/ticket-worker/SKILL.md` ([ticket autostart](docs/ticket-autostart.md)). For these the start-of-task gate is met without an Epic or a board item: before any write the run checks author, label and its own authority. Its claim comment on the ticket is the opening Agent Run record. It then sets scope, acceptance criteria, risks, checks and rollback before the first edit, and finishes the record in the pull request, or in its last comment on the issue when there is none.
- Read and change the board with `gh project` on a machine whose GitHub CLI has the `project` scope, currently the owner's Mac. Cloud sessions cannot reach GitHub Projects. For them the start-of-task gate is met by a ticket brief instead: title, status, scope, dependencies, and acceptance criteria. The brief comes from a session on the Mac that read the board, or from the owner's own request when no ticket exists yet. If neither gives the scope and dependencies, get the brief before starting. The pull request repeats the title and states the needed status, and the board is changed from the Mac.
- An Epic is a draft item. Its tickets name it on a `Parent:` line in their body, and dependencies on a `Depends on:` line.
- Pull requests are public. When a ticket title would reveal an unfixed vulnerability or another private detail, use a neutral title in public text and note the pull request number in the ticket.
- A ticket and its pull request link to each other: the pull request says `Refs #<issue>`, and the issue's first line says `**Pull request:** #<number>`. An issue opened by `github-actions[bot]` gets that line as a comment instead. A ticket that is only a draft item gets the pull request's address in its body.
- If the board and a pull request disagree, the merged code decides, and the board is corrected.

## Start-of-task gate

Before implementation or any external state change:

1. Inspect `git status`, the active branch, applicable instructions, and current production state. Preserve unrelated user changes.
2. Find the relevant ticket on the task board. Multi-slice work must have an Epic; every executable ticket must name it on its `Parent:` line.
3. Confirm objective, dependencies, acceptance criteria, risks, verification, rollback, and required authority. Move a ticket to `Ready` only when dependencies are satisfied.
4. Start the Agent Run record before work, in the format of `agents/runs/README.md`. Add one entry for every delegated agent before spawning it, including read-only, failed, blocked, or cancelled work.
5. For codebase questions, query Graphify first when `graphify-out/graph.json` exists, then inspect the narrow source paths it returns.

No migration implementation begins from an unreviewed idea or an unbounded ticket.

## Epic and ticket lifecycle

- `Inbox`: captured but not decision-complete.
- `Ready`: acceptance criteria and dependencies make it executable.
- `In Progress`: exactly one primary role owns it.
- `Review`: implementation/evidence is complete and an independent review is active.
- `Blocked`: cannot progress without a named decision or external change.
- `Done`: acceptance criteria, tests, documentation, Agent Runs, and closure review all pass.
- Abandoned or superseded work has no status of its own: write the reason in the item and archive it on the board. Do not mark it `Done` and do not delete it.

Prefer tickets that one agent can complete in one or two focused days. One implementation ticket normally maps to one `codex/*` branch and one pull request. Do not mix setup/refactor work with unrelated dirty changes.

## Delegation contract

- Only the Orchestrator may spawn agents for this project workflow.
- Delegate only independent, bounded subtasks that can run in parallel.
- Every handoff includes context, objective, inputs, constraints, acceptance criteria, expected evidence, escalation rule, primary role, ticket, branch expectation, and review requirement.
- Specialists do not recursively spawn other agents under this governance.
- The Orchestrator owns integration, status transitions, task board writes, and final authority checks.
- Finalize every Agent Run with status, timestamps, duration, result, evidence links, and error/blocker details. The record goes into the pull request description before the ticket is `Done`; `agents/runs/README.md` has the format and the case without a pull request.

### Cost-aware model routing

- Keep the primary Orchestrator on `gpt-5.6-sol` with `high` reasoning for requirements, decomposition, integration, and final decisions.
- Use `gpt-5.3-codex-spark` with `medium` reasoning by default for bounded code exploration, implementation, and targeted QA.
- Use `gpt-5.6-luna` with `medium` reasoning for narrow research, inventory, repetitive processing, and grounded documentation work.
- Use `gpt-5.6-terra` with `high` reasoning for ordinary independent closure review and complex but non-critical integration analysis.
- Reserve `gpt-5.6-sol` with `high` reasoning for architecture, security, data-loss, PostgreSQL atomicity, production operations, and exact-head release gates.
- Work in one vertical scope with at most two concurrent, disjoint subagents. Do not create an idle agent pool or delegate a small sequential task when coordination would cost more than direct execution.
- Record the selected model, reasoning effort, and cost/quality rationale in every delegated handoff and Agent Run. Never silently substitute an unavailable model. When Spark alone is unavailable or outside its documented ticket budget, the Orchestrator may explicitly select the registered Terra `integration_builder` after recording the failure and confirming that scope, risk, and authority remain bounded; otherwise stop and escalate.
- Record runtime model evidence from the launcher or spawn request. Never ask a subagent to infer or self-report its model from `.codex/config.toml` or role documentation.
- Every Spark handoff includes a file/tool/output budget. Defaults are 6 files, 8 tool calls, and 500 words for exploration; 8 files, 12 tool calls, and 700 words for implementation or QA. A worker returns `NEEDS_NARROWING` before exceeding the budget.
- Spark agents use targeted searches, ranges, and concise failure excerpts. They must not dump complete large files, broad repository listings, full diffs, or full logs when narrower evidence is sufficient.
- Custom role profiles live in `.codex/agents/`; `.codex/config.toml` defines project defaults. Explicit spawn overrides are allowed only when the handoff explains why the default is insufficient.

### Automatic orchestration decision

After the start-of-task gate, the Orchestrator decides automatically whether to work directly or delegate; the user does not need to request subagents for each ticket. Keep the complete user, ticket, risk, and integration context in the Sol primary thread. Give each worker only the minimum bounded context it needs and integrate its distilled result back into the primary thread.

Make the routing decision before loading a specialist skill, querying Graphify, or reading repository files. For a delegated code-mapping task, Sol passes the question and audit IDs to `code_explorer`; the worker owns Graphify and source inspection. Sol must not duplicate that exploration or load the full Graphify skill before spawn.

Use this routing order:

1. Work directly in Sol when the task is trivial, tightly sequential, immediately blocks the next decision, or requires the Orchestrator's full cross-ticket context.
2. Spawn `code_explorer` for bounded read-only code mapping, `builder` for a clear routine implementation, or `qa` for targeted verification. These Spark roles are the first choice while the active host exposes Spark and quota is available.
3. Spawn `researcher` or `documentation` for narrow evidence or grounded documentation work that fits Luna.
4. Spawn `reviewer` for ordinary independent review. Spawn `integration_builder` only when Spark is unavailable or the implementation is too cross-file for the documented Spark budget but does not cross a Sol risk boundary.
5. Keep architecture, security, data-loss, PostgreSQL atomicity, production operations, and exact-head release gates on Sol through `critical_reviewer` or `ops`. Exception (owner, 2026-12-23): in Claude Code, the `release-manager` agent holds the release decision and tag for a normal release under the conditions in `CLAUDE.md`.

Automatic delegation is limited to the user-authorized ticket and branch-local scope. It never grants authority to merge, deploy, rotate secrets, change production settings, expose networks, delete data, or make another external write. If Spark quota or availability fails, record the failure and either explicitly select the bounded Terra `integration_builder` fallback or stop and escalate; never silently reroute the task. Use at most two concurrent, disjoint workers and never create an idle pool.

#### Automatic audit handoff

- When the Orchestrator decides to delegate a bounded subtask, add the delegated Agent Run entry immediately before spawn and pass both the ticket title and the Agent Run ID (`<role>-<number>`, for example `builder-1`) in the worker handoff. This audit write is allowed within the already user-authorized ticket; it grants no additional product or release authority.
- Reuse a host-created delegated Agent Run instead of creating a duplicate. Record the actual model and reasoning effort from launcher or spawn metadata, never from worker self-report.
- A read-only standalone run without a pre-created Agent Run ID returns `DELEGATION_BLOCKED_AUDIT` instead of absorbing delegated exploration into Sol, unless the task independently qualifies for the small direct-work path.
- Creating the audit record and passing its ID are part of automatic orchestration and do not require a second user request after the ticket and task are authorized.
- When a worker returns `NEEDS_NARROWING`, integrate that result directly. Do not let Sol continue the same exploration unless the user authorizes a narrower follow-up.

Role contracts and escalation boundaries are in `agents/roles.md`.

## Closure review and retrospective

- Every task that mutates code, schema, configuration, infrastructure, deployment, architecture, project instructions, or external project state requires exactly one independent closure-review agent before `Done`.
- The closure reviewer is read-only first and must not spawn agents. It reports `PASS`, `FAIL`, or `BLOCKED`, severity-ranked findings, missing evidence, scope drift, and the exact recommended ticket status.
- The closure reviewer never edits `AGENTS.md` or workflow rules autonomously. Improvements require an Orchestrator decision and a reviewed follow-up change.
- Trivial Q&A and bounded read-only lookups do not require a reviewer.
- Every Epic gets one final retrospective after delivery verification. The retrospective measures outcomes, regressions, process/tool cost, Graphify value, and creates only evidence-backed follow-up tickets. It must not trigger another retrospective recursively.

## Durable project memory

- Agent Run records in pull requests are the activity/audit history; do not commit raw activity logs.
- Store only reusable, verified lessons in `agents/memory/<role>.md` using the template in `agents/memory/README.md`.
- Each memory entry needs date, lesson, evidence, applicability, and invalidation condition.
- Read only the shared memory and the memory relevant to the current role/task to control context size.
- Task-local speculation stays in the ticket or PR, not durable memory.
- At closure, the reviewer may propose a memory entry; the Orchestrator applies it only when supported by evidence.

## Database and NestJS migration invariants

- Ordered files in `db/migrations/` remain the authoritative schema history. Never edit an applied migration; add a forward migration.
- Drizzle schema parity does not prove function bodies, grants, RLS, policies, indexes, defaults, or checks. Verify those separately.
- Keep lock, lease, `SKIP LOCKED`, optimistic-version, token-CAS, multi-table publication, review, scheduling, and audit-queue transitions in atomic PostgreSQL functions unless an independently reviewed replacement proves equivalent.
- Do not use production dual writes. Compare old/new mutation behavior only on isolated integration fixtures.
- Preserve legacy snake_case DTOs, bigint parsing, timestamps, null semantics, error codes, manual `/news`, manual Publish, idempotent publication, and 22:00–08:00 `Europe/Madrid` quiet-hours checkpoint recovery until the cutover ticket explicitly changes them.
- Use one shared PostgreSQL pool and one Drizzle database provider. A single runtime coordinator owns shutdown; do not close the pool before polling and scheduling stop.
- Keep the legacy entrypoint available until clean-database parity, emitted build artifacts, Docker smoke tests, rollback, and production verification pass.

## Verification and release authority

- Run the smallest relevant checks during development and the complete ticket-required suite before review.
- Baseline commands include `npm run typecheck`, `npm test`, `npm run test:drizzle`, `npm run test:drizzle:sources`, and clean-database integration checks when persistence changes.
- User-visible Telegram, scheduler, deployment, or database behavior requires QA evidence.
- Do not merge, deploy, cut over, rotate secrets, change network exposure, delete data, or retire rollback infrastructure without explicit authority for that action.
- Standing authority to squash-merge a PR into `main` exists only under the conditions in `CLAUDE.md`, "Codex review loop". A normal release through `release-manager` is also authorized under the conditions there. Everything else in the line above still needs explicit authority.
- A PR description must name its ticket by title (or a neutral one, see "Task board") and include the Agent Run record, scope, why, tests, risks, rollback, and follow-ups.

## Graphify

This project has a persistent code-only knowledge graph in `graphify-out/`. It is AST-derived and uses no LLM/API tokens.

- For codebase questions, first run `graphify query "<question>" --budget 1400` when `graphify-out/graph.json` exists.
- Use `graphify path "<A>" "<B>"`, `graphify explain "<concept>"`, or `graphify affected "<concept>"` for narrower relationships.
- Verify migration-critical findings with `rg`, source files, SQL migrations, and tests; Graphify does not model full column/constraint/function semantics.
- After modifying code, run `graphify extract . --code-only` so this project's
  graph remains code-only. Do not use the generic `graphify update .` here: it
  can add changed Markdown to the graph. After intentional code deletion, use
  the documented force flow only after reviewing the shrink.
- Dirty generated graph files are expected. Do not skip Graphify solely because they are dirty.
- Record useful/dead-end/corrected query outcomes with `graphify save-result`, and run `graphify reflect` only at an Epic retrospective.
- Re-evaluate Graphify at Epic closure. Remove it in a reviewed change if measured navigation value no longer justifies repository churn or maintenance time.

The project-scoped skill is at `.codex/skills/graphify/SKILL.md`; `.codex/hooks.json` runs the lightweight pre-tool freshness check.

## README synchronization

- Update `README.md` in the same change when verified work materially changes project capabilities, architecture, setup, operation, deployment, safety boundaries, or the contributor/agent workflow.
- Keep README statements concise and current. Link detailed runbooks or specifications instead of duplicating them, and clearly separate shipped behavior from plans or assumptions.
- Do not create README churn for internal refactors with no externally relevant effect. The Orchestrator records the README decision in the ticket or PR, and the closure reviewer checks it.

## Documentation links

- `docs/engineering-workflow.md`
- `docs/agent-operating-manual.md`
- `docs/nestjs-drizzle-migration-blueprint.md`
- `docs/graphify-evaluation.md`
- `docs/database-migration.md`
- `docs/architecture.md`
- `docs/oracle-deployment.md`

## Review guidelines

There are at most three review rounds per pull request, so make the first one complete.

- Read the whole diff and the code it calls or is called by before reporting.
- Report every finding you have in this round, not only the most severe ones. Do not hold any back for a later round.
- In later rounds, check the fixes and report only what they broke or left open, plus anything P0 or P1.
- Each finding names the file and line, the concrete failure and a suggested fix.
