# Agent Run records

The audit log of engineering agents is the `## Agent Runs` section of the pull request description. Add an entry when a run starts and complete it when the run ends:

```markdown
## Agent Runs

- **builder-1** (Builder, <model>, <reasoning effort>) — Succeeded
  - Started / finished (UTC), duration:
  - Model choice: cost/quality rationale (delegated runs)
  - Objective:
  - Result:
  - Evidence:
  - Error or blocker:
```

Status is one of Running, Succeeded, Failed, Blocked or Cancelled.

Rules:

- Before the pull request exists, keep the entries in the working notes and put them into the description when it is opened.
- Work without a pull request is recorded in the body of its ticket on the task board. A session that cannot reach the board reports the entries to the Orchestrator, which adds them.
- Pull requests here are public. Never include secrets, credentials, private keys, database URLs, raw provider payloads, or details of an unfixed vulnerability.
- Do not write these records to Notion and do not commit them to this folder.

The bot's own scheduled runs are a different thing: the application records them, and `docs/operations.md` describes where.
