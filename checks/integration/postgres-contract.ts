import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";

const enabled = process.env.RUN_DATABASE_INTEGRATION === "1";
const connectionString =
  process.env.DATABASE_TEST_URL ?? process.env.DATABASE_URL;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test(
  "A failed contract check leaves a private report without credentials or rows",
  { skip: !enabled || !connectionString },
  async (t) => {
    const pool = new Pool({ connectionString, max: 1 });
    const directory = await mkdtemp(path.join(tmpdir(), "postgres-contract-"));
    const output = path.join(directory, "report.json");
    const suffix = randomUUID().replaceAll("-", "");
    const table = `contract_probe_${suffix}`;
    const rowMarker = `row-marker-${suffix}`;

    t.after(async () => {
      await pool.query(`drop table if exists public.${table}`);
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    });

    // One table too many, without row-level security and with a column open to
    // an outsider: three broken invariants.
    await pool.query(`create table public.${table} (value text)`);
    await pool.query(`grant select (value) on public.${table} to anon`);
    await pool.query(`insert into public.${table} values ($1)`, [rowMarker]);

    const result = await new Promise<{ code: unknown; stderr: string }>(
      (resolve) => {
        execFile(
          process.execPath,
          ["scripts/postgres-contract.mjs", "--output", output],
          {
            cwd: root,
            timeout: 60_000,
            env: { PATH: process.env.PATH, DATABASE_URL: connectionString },
          },
          (error, _stdout, stderr) =>
            resolve({ code: error ? error.code : 0, stderr }),
        );
      },
    );

    assert.equal(result.code, 1);
    assert.match(result.stderr, /PostgreSQL contract invariants failed/);
    assert.match(
      result.stderr,
      new RegExp(`application tables without RLS: ${table}`),
    );
    assert.match(
      result.stderr,
      new RegExp(`untrusted column grants: anon:${table}\\.value:SELECT`),
    );

    assert.equal((await stat(output)).mode & 0o777, 0o600);
    const report = await readFile(output, "utf8");
    const inventory = JSON.parse(report) as { tables: { name: string }[] };
    assert.ok(inventory.tables.some(({ name }) => name === table));

    assert.ok(!report.includes(rowMarker), "the report holds a table row");
    const password = decodeURIComponent(new URL(connectionString!).password);
    assert.ok(password, "the test needs a connection with a password");
    // Compared as a boolean, so that a failure does not print the password.
    assert.ok(!report.includes(password), "the report holds the password");
  },
);
