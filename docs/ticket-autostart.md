# Tickets that start Claude

A labelled GitHub issue starts a Claude session in the cloud, through the scheduled task under [Setup](#setup). It runs every 3 hours during the day, and every hour, day and night, until 2027-01-03. A GitHub event is configured too, but do not count on it: it had not started a run in the first tests. No key is stored anywhere, no Mac is needed, and runs count against
the owner's Claude subscription.

```mermaid
flowchart TD
  A[Bot error or outage] --> B[Watchdog opens an issue<br/>bot-error / incident]
  C[Owner writes an issue<br/>and adds the label claude] --> D
  C --> S
  B --> S
  B --> D{GitHub event:<br/>issue labeled}
  D -. not seen working yet .-> E[Claude starts in the cloud]
  S[Schedule, see Setup] --> E
  E --> F{Trusted author<br/>and label?}
  F -- no --> X[Ends at once]
  F -- yes --> G[Fix and test]
  G --> H[Pull request, review by Codex<br/>or Opus, at most 3 rounds]
  H --> T[Merge, try on the<br/>integration stage]
  T --> I[Release, health check]
  I --> J[Bot message to the owner,<br/>issue closed]
```

## How to give it a task

Open an issue in this repository and add the label `claude`, and `P1`, `P2` or `P3` if the order matters. A scheduled run takes one such issue (until 2027-01-03 it goes on until none is left), the most important first. The repository is public: a task with private detail belongs on the
[board](https://github.com/users/ferbert-dev/projects/1) instead, which does not start anything.

## Setup

The scheduled task lives in the owner's Claude account, not in this repository. It is set up like this (2026-12-23):

| Setting | Value |
|---|---|
| Page | <https://claude.ai/code/routines>, task "Задачи с GitHub: взять и сделать" |
| Prompt | follow `.claude/skills/ticket-worker/SKILL.md` on `origin/main` |
| GitHub event | `ferbert-dev/telegram-news-agent`, Issue, `labeled` only; on, but it had not started a run in the first tests on 2026-12-23 (labels set by Claude) |
| Schedule | every 3 hours from 07:17 to 22:17 Europe/Madrid; from 2026-12-25 to 2027-01-03 every hour at :17, day and night, because the owner has limit to spare. This is what starts runs today |
| GitHub identity | posts as `ferbert-dev` through the Claude GitHub App; may push `codex/issue-*` and `release/*`, merge and dispatch workflows |

The Claude GitHub App must be installed on the repository. While only the schedule
starts runs, a ticket waits up to 3 hours, or until 07:17 if it comes after 22:17 (up to an hour in the hourly period, when no other ticket is in work). The event can be added only by the owner on that page. Every run checks its identity
and push permission before it takes a turn, and ends if they are missing. Before relying on the schedule after a change of account or permissions, prove merge and
deploy with one small real ticket.
The issues for errors and outages come from `ops/error-journal-watchdog.sh` and the [watchdog](watchdog.md). Every run also starts the watchdog if its last check is older than 45 minutes.

## Safety

- Anyone can open an issue here, but only people with triage access can label one, and Claude cannot filter issue events by label. So the run itself checks author and label.
  Keep `claude`, `bot-error` and `incident` out of issue templates, which would let outsiders set them.
- Several runs may work at once, each on a ticket it has claimed with a comment there. Merging, the integration stage and releasing go one run at a time, by turns on the locked
  [issue 191](https://github.com/ferbert-dev/telegram-news-agent/issues/191); the others wait. A run that finds every ticket claimed ends. A claim or a turn expires 3 hours after its last edit, and the
  next run continues the unfinished pull request.
- GitHub events over Claude's hourly cap are dropped. The next scheduled run picks up what was missed.
- A run may fix code and release it. Any other production change waits for the owner.
- `needs-owner` stops the work on an issue. Answer in the issue and remove the label, in any order. The next scheduled run goes on.

To stop everything, turn the scheduled task off on the page above.
