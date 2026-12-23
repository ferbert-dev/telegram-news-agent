# Tickets that start Claude

A labelled GitHub issue starts a Claude session in the cloud. No key is stored anywhere, no Mac is needed, and runs count against
the owner's Claude subscription.

```mermaid
flowchart TD
  A[Bot error or outage] --> B[Watchdog opens an issue<br/>bot-error / incident]
  C[Owner writes an issue<br/>and adds the label claude] --> D
  B --> D{GitHub event:<br/>issue labeled}
  D --> E[Claude starts in the cloud]
  S[Daily sweep] --> E
  E --> F{Trusted author<br/>and label?}
  F -- no --> X[Ends at once]
  F -- yes --> G[Fix and test]
  G --> H[Pull request, review by Codex<br/>or Opus, at most 3 rounds]
  H --> I[Merge, release, health check]
  I --> J[Bot message to the owner,<br/>issue closed]
```

## How to give it a task

Open an issue in this repository and add the label `claude`. The repository is public: a task with private detail belongs on the
[board](https://github.com/users/ferbert-dev/projects/1) instead, which does not start anything.

## Parts

| Part | Where |
|---|---|
| Scheduled task (GitHub event "issue labeled", and a daily sweep) | <https://claude.ai/code/routines> |
| What a run does | `.claude/skills/ticket-worker/SKILL.md` |
| Issues for errors and outages | `ops/error-journal-watchdog.sh`, [watchdog](watchdog.md) |

## Safety

- Anyone can open an issue here, but only people with triage access can label one. The run checks author and label again.
  Keep `claude`, `bot-error` and `incident` out of issue templates, which would let outsiders set them.
- One ticket at a time, held by a claim comment that expires after 6 hours.
- GitHub events over Claude's hourly cap are dropped. The daily sweep picks up what was missed.
- `needs-owner` stops the work on an issue until the owner answers and removes it.

To stop everything, turn the scheduled task off on the page above.
