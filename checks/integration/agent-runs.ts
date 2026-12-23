import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { Pool } from "pg";

import { createDrizzleDatabase } from "../../src/database/drizzle-client.js";
import { AgentRunsRepository } from "../../src/database/repositories/agent-runs-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION === "1";
const connectionString =
  process.env.DATABASE_TEST_URL ?? process.env.DATABASE_URL;

test(
  "agent runs are recorded in the management schema and finish exactly once",
  { skip: !enabled || !connectionString },
  async () => {
    const pool = new Pool({ connectionString, max: 2 });
    const repository = new AgentRunsRepository(pool, createDrizzleDatabase(pool));
    const reference = randomUUID();
    try {
      const id = await repository.startAgentRun({ kind: "scheduled_news", reference });
      const read = async () =>
        (await pool.query("select * from management.agent_runs where id = $1", [id])).rows[0];

      let row = await read();
      assert.equal(row.status, "running");
      assert.equal(row.reference, reference);
      assert.equal(row.finished_at, null);

      assert.equal(
        await repository.finishAgentRun({ id, status: "failed", errorCode: "Error" }),
        true,
      );
      assert.equal(
        await repository.finishAgentRun({ id, status: "succeeded", outcome: "published" }),
        false,
      );
      row = await read();
      assert.equal(row.status, "failed");
      assert.equal(row.error_code, "Error");
      assert.ok(row.finished_at instanceof Date);
    } finally {
      await pool.query("delete from management.agent_runs where reference = $1", [reference]);
      await pool.end();
    }
  },
);
