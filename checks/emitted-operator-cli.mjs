import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// The operator commands as an operator starts them: a separate process from
// dist/. Nothing listens on this port, so no command can touch a database.
const run = (cli, args, env) =>
  spawnSync(process.execPath, [`dist/composition/${cli}-cli.js`, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: process.env.PATH, ...env },
  });
const unreachable = {
  DATABASE_URL: "postgresql://nobody:operator-secret@127.0.0.1:1/none",
};

for (const cli of ["sources", "drafts"]) {
  const unconfigured = run(cli, ["list"], {});
  assert.equal(unconfigured.status, 1);
  assert.equal(unconfigured.stderr, "DATABASE_URL is required\n");

  // Reaching the usage text proves the whole container resolved from dist/.
  const usage = run(cli, ["nonsense", "--id", "1"], unreachable);
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, new RegExp(`^Usage: ${cli} <list\\|`, "m"));

  const listed = run(cli, ["list"], unreachable);
  assert.equal(listed.status, 1);
  assert.equal(listed.stdout, "");
  assert.match(listed.stderr, /ECONNREFUSED/);
  assert.ok(!listed.stderr.includes("operator-secret"));
}

// These two take no command name, so a refused argument and a refused
// connection show that their entry points work.
const badArgument = run("pipeline", ["--window-hours", "x"], unreachable);
assert.equal(badArgument.status, 1);
assert.equal(badArgument.stderr, "--window-hours must be a positive number\n");
const pipeline = run("pipeline", [], { ...unreachable, OPENAI_API_KEY: "test" });
assert.equal(pipeline.status, 1);
assert.equal(pipeline.stdout, "");
assert.match(pipeline.stderr, /ECONNREFUSED/);
assert.ok(!pipeline.stderr.includes("operator-secret"));

const telegram = run("telegram-check", [], {});
assert.equal(telegram.status, 1);
assert.equal(telegram.stderr, "TELEGRAM_BOT_TOKEN is required\n");
