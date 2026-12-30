import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { Pool } from "pg";

import { createDrizzleDatabase } from "../../src/database/drizzle-client.js";
import { ManagementEventsRepository } from "../../src/database/repositories/management-events-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION === "1";
const connectionString =
  process.env.DATABASE_TEST_URL ?? process.env.DATABASE_URL;

test(
  "management events converge unresolved fingerprints and recur after resolution",
  { skip: !enabled || !connectionString },
  async () => {
    const pool = new Pool({ connectionString, max: 2 });
    const repository = new ManagementEventsRepository(
      pool,
      createDrizzleDatabase(pool),
    );
    const fingerprint = randomUUID().replaceAll("-", "").padEnd(64, "0");
    const input = {
      fingerprint,
      kind: "error" as const,
      source: "integration_check",
      code: "expected_failure",
      message: "redacted\u0000 message",
      stack: "Error\n    at check (src/checks/integration.ts:1:1)",
    };

    try {
      const first = await repository.recordManagementEvent(input);
      const repeated = await repository.recordManagementEvent(input);
      assert.equal(first.isNew, true);
      assert.equal(repeated.isNew, false);
      assert.equal(repeated.id, first.id);

      let row = (
        await pool.query(
          "select * from management.events where id = $1",
          [first.id],
        )
      ).rows[0];
      assert.equal(row.occurrences, 2);
      assert.ok(row.last_seen_at >= row.first_seen_at);

      // Two occurrences at once: one of them sends the message.
      assert.deepEqual(
        (await Promise.all([
          repository.claimManagementEventNotification(first.id),
          repository.claimManagementEventNotification(first.id),
        ])).sort(),
        [false, true],
      );
      assert.equal(await repository.findNotificationChat("@no-such-channel"), null);
      assert.equal(await repository.markManagementEventNotified(first.id), true);
      assert.equal(await repository.markManagementEventNotified(first.id), false);
      await pool.query(
        "update management.events set resolved_at = now() where id = $1",
        [first.id],
      );

      const recurrence = await repository.recordManagementEvent(input);
      assert.equal(recurrence.isNew, true);
      assert.notEqual(recurrence.id, first.id);
      row = (
        await pool.query(
          "select count(*)::integer as count from management.events where fingerprint = $1",
          [fingerprint],
        )
      ).rows[0];
      assert.equal(row.count, 2);
    } finally {
      await pool.query(
        "delete from management.events where fingerprint = $1",
        [fingerprint],
      );
      await pool.end();
    }
  },
);
