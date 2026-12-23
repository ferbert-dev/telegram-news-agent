#!/usr/bin/env node
// Status line: shows plan usage and saves it for delegate.mjs, which cannot see it otherwise.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const file = process.env.CLAUDE_USAGE_FILE || join(homedir(), '.claude', 'usage-limits.json');
let data = {};
try {
  data = JSON.parse(readFileSync(0, 'utf8'));
} catch {}

const limits = data.rate_limits;
const parts = [data.model?.display_name ?? 'Claude'];
if (limits) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(limits));
  for (const [key, label] of [['five_hour', '5h'], ['seven_day', '7d']]) {
    const used = limits[key]?.used_percentage;
    if (typeof used === 'number') parts.push(`${label} ${Math.round(used)}%`);
  }
}
console.log(parts.join(' | '));
