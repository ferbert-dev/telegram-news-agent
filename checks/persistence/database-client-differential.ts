import assert from "node:assert/strict";
import test from "node:test";

import { types, type Pool, type PoolConfig } from "pg";

/**
 * The PostgreSQL pool factory, legacy against typed, on the same environment.
 *
 * `src/database/database-client.ts` replaces the frozen `src/database.js` for
 * `DatabaseModule`. Both modules also install a process-wide INT8 parser when
 * they load, so each is imported here after that parser is reset: otherwise
 * the first import would hide a parser the second one lost.
 */
type DatabaseClientModule = {
  getDatabaseConfig(env?: NodeJS.ProcessEnv): PoolConfig;
  createDatabaseClient(config?: PoolConfig): Pool;
};

const INT8 = types.builtins.INT8;
const unparsed = (value: string) => value;

async function loadWithOwnParser(load: () => Promise<unknown>) {
  types.setTypeParser(INT8, unparsed);
  const module = (await load()) as DatabaseClientModule;
  return { module, parser: types.getTypeParser(INT8) as (value: string) => unknown };
}

const legacy = await loadWithOwnParser(() => import("../../src/database.js"));
const typed = await loadWithOwnParser(() => import("../../src/database/database-client.js"));

function outcome(run: () => unknown) {
  try {
    return { value: run() };
  } catch (error) {
    assert.ok(error instanceof Error);
    return { name: error.name, message: error.message };
  }
}

const URL = "postgresql://agent:secret@127.0.0.1:1/news";
const NUMBERS = [undefined, "", "  ", "1", " 3 ", "0", "-1", "1.5", "1e3", "0x10", "ten", "Infinity", "9007199254740993"];
const VARIABLES = ["DATABASE_POOL_MAX", "DATABASE_CONNECT_TIMEOUT_MS", "DATABASE_IDLE_TIMEOUT_MS"];

test("both loads install the same INT8 parser", () => {
  assert.notEqual(legacy.parser, unparsed);
  assert.notEqual(typed.parser, unparsed);
  assert.notEqual(typed.parser, legacy.parser);
  for (const value of ["0", "42", "-7", "9007199254740991", "9223372036854775807"]) {
    assert.equal(typeof typed.parser(value), "number");
    assert.equal(typed.parser(value), legacy.parser(value), value);
  }
});

test("both read the same configuration or refuse with the same error", () => {
  const environments: NodeJS.ProcessEnv[] = [
    {},
    { DATABASE_URL: "" },
    { DATABASE_URL: "   " },
    { DATABASE_POOL_MAX: "0" },
    { DATABASE_URL: ` ${URL} ` },
    // Two faults at once: the order of the checks decides which one is named.
    { DATABASE_URL: URL, DATABASE_POOL_MAX: "0", DATABASE_IDLE_TIMEOUT_MS: "x" },
    ...VARIABLES.flatMap((name) =>
      NUMBERS.map((value) => ({ DATABASE_URL: URL, [name]: value })),
    ),
  ];
  for (const env of environments) {
    assert.deepEqual(
      outcome(() => typed.module.getDatabaseConfig(env)),
      outcome(() => legacy.module.getDatabaseConfig(env)),
      JSON.stringify(env),
    );
  }
});

test("both build a pool with the same options, by default from process.env", async () => {
  const names = ["DATABASE_URL", ...VARIABLES];
  const previous = names.map((name) => [name, process.env[name]] as const);
  const pools: Pool[] = [];
  const options = (create: () => Pool) => {
    const pool = create();
    pools.push(pool);
    return { ...pool.options };
  };
  try {
    for (const name of names) delete process.env[name];
    const missing = outcome(() => legacy.module.createDatabaseClient());
    assert.deepEqual(missing, { name: "Error", message: "DATABASE_URL is required" });
    assert.deepEqual(outcome(() => typed.module.createDatabaseClient()), missing);

    process.env.DATABASE_URL = URL;
    process.env.DATABASE_POOL_MAX = "3";
    const fromEnvironment = options(() => typed.module.createDatabaseClient());
    assert.equal(fromEnvironment.max, 3);
    assert.deepEqual(fromEnvironment, options(() => legacy.module.createDatabaseClient()));

    const explicit = { connectionString: URL, max: 7 };
    assert.deepEqual(
      options(() => typed.module.createDatabaseClient(explicit)),
      options(() => legacy.module.createDatabaseClient(explicit)),
    );
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await Promise.all(pools.map((pool) => pool.end()));
  }
});
