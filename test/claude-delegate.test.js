import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, usedPercent } from '../.claude/scripts/delegate.mjs';

const limits = { five_hour: { used_percentage: 20 }, seven_day: { used_percentage: 58 } };
const answer = (choice) => async () => ({
  ok: true,
  json: async () => ({ answers: { executor: { choice, confidence: 0.9 } } }),
});

test('takes the fuller window and ignores one that has reset', () => {
  assert.equal(usedPercent(limits), 58);
  assert.equal(usedPercent({ five_hour: { used_percentage: 90, resets_at: 1 } }), null);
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
