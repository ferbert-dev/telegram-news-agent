#!/usr/bin/env node
// Should this task go to Codex? Below the threshold: no, without asking anyone.
// Above it Jev decides. Any doubt or failure keeps the task with Claude.
// Usage: node .claude/scripts/delegate.mjs "<task, one or two sentences>"
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function usedPercent(limits, now = Date.now() / 1000) {
  const values = [limits?.five_hour, limits?.seven_day]
    .filter((w) => typeof w?.used_percentage === 'number' && Number.isFinite(w.resets_at) && w.resets_at > now)
    .map((w) => w.used_percentage);
  return values.length ? Math.max(...values) : null;
}

// Unset means 50. Anything that is not a percentage returns null, which keeps the task with Claude.
export function parseThreshold(raw) {
  if (raw === undefined || raw === '') return 50;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

export async function decide({ task, limits, threshold = 50, apiKey, fetchImpl = fetch }) {
  const used = usedPercent(limits);
  const claude = (reason) => ({ to: 'claude', used, reason });
  if (used === null) return claude('usage unknown');
  if (threshold === null) return claude('invalid CLAUDE_CODEX_THRESHOLD');
  if (used < threshold) return claude(`below ${threshold}%`);
  if (!apiKey) return claude('no OPENROUTER_API_KEY');
  try {
    const response = await fetchImpl('https://openrouter.ai/api/alpha/decisions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'typesafe/jev-1.13',
        state: { task, claude_plan_used_percent: used },
        questions: {
          executor: {
            type: 'choice',
            instructions: 'Claude is running low on its plan limit. Who should implement this coding task?',
            criteria: {
              codex: 'A self-contained implementation, fix or test task with a clear goal that can be checked by running tests.',
              claude: 'Planning, architecture, review, production, release, secrets, database migrations, or a task that depends on the conversation so far.',
            },
          },
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return claude(`Jev HTTP ${response.status}`);
    const answer = (await response.json()).answers?.executor;
    if (answer?.choice !== 'codex') return claude('Jev chose Claude');
    return { to: 'codex', used, reason: `Jev, confidence ${answer.confidence}` };
  } catch (error) {
    return claude(`Jev unavailable: ${error.name}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.env.CLAUDE_USAGE_FILE || join(homedir(), '.claude', 'usage-limits.json');
  let limits = null;
  try {
    limits = JSON.parse(readFileSync(file, 'utf8'));
  } catch {}
  console.log(JSON.stringify(await decide({
    task: process.argv.slice(2).join(' '),
    limits,
    threshold: parseThreshold(process.env.CLAUDE_CODEX_THRESHOLD),
    apiKey: process.env.OPENROUTER_API_KEY,
  })));
}
