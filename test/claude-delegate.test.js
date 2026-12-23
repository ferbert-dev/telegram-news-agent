import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, parseThreshold, usedPercent } from '../.claude/scripts/delegate.mjs';

const later = Date.now() / 1000 + 3600;
const limits = {
  five_hour: { used_percentage: 20, resets_at: later },
  seven_day: { used_percentage: 58, resets_at: later },
};
const answer = (choice) => async () => ({
  ok: true,
  json: async () => ({ answers: { executor: { choice, confidence: 0.9 } } }),
});

test('takes the fuller window and ignores one without a future reset time', () => {
  assert.equal(usedPercent(limits), 58);
  for (const resets_at of [1, undefined, 'soon']) {
    assert.equal(usedPercent({ five_hour: { used_percentage: 90, resets_at } }), null);
  }
});

test('asks Jev only above the threshold', async () => {
  let calls = 0;
  const never = async () => {
    calls += 1;
    return answer('codex')();
  };
  assert.equal((await decide({ task: 't', limits, threshold: 60, apiKey: 'k', fetchImpl: never })).to, 'claude');
  assert.equal((await decide({ task: 't', limits: null, apiKey: 'k', fetchImpl: never })).to, 'claude');
  assert.equal(calls, 0);
  assert.equal((await decide({ task: 't', limits, apiKey: 'k', fetchImpl: answer('codex') })).to, 'codex');
  assert.equal((await decide({ task: 't', limits, apiKey: 'k', fetchImpl: answer('claude') })).to, 'claude');
});

test('keeps the task with Claude when Jev fails', async () => {
  const down = async () => ({ ok: false, status: 500 });
  assert.equal((await decide({ task: 't', limits, apiKey: 'k', fetchImpl: down })).to, 'claude');
});

test('accepts only a percentage as the threshold', () => {
  assert.equal(parseThreshold(undefined), 50);
  assert.equal(parseThreshold('0'), 0);
  for (const raw of ['-1', '101', 'half']) assert.equal(parseThreshold(raw), null);
});
