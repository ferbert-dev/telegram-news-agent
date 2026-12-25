import { Pool, types, type PoolConfig } from "pg";

// Process-wide on purpose: bigint ids and counters must arrive as numbers in
// every repository, not as the strings `pg` returns by default.
types.setTypeParser(types.builtins.INT8, (value) => Number(value));

function positiveInteger(
  value: string | undefined,
  name: string,
  fallback: number,
): number {
  const normalized = value?.trim();
  if (!normalized) {
    return fallback;
  }
  const parsed = Number(normalized);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

export function getDatabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig {
  const connectionString = env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error("DATABASE_URL is required");
  }

  return {
    connectionString,
    max: positiveInteger(env.DATABASE_POOL_MAX, "DATABASE_POOL_MAX", 4),
    connectionTimeoutMillis: positiveInteger(
      env.DATABASE_CONNECT_TIMEOUT_MS,
      "DATABASE_CONNECT_TIMEOUT_MS",
      5_000,
    ),
    idleTimeoutMillis: positiveInteger(
      env.DATABASE_IDLE_TIMEOUT_MS,
      "DATABASE_IDLE_TIMEOUT_MS",
      30_000,
    ),
    allowExitOnIdle: true,
  };
}

export function createDatabaseClient(
  config: PoolConfig = getDatabaseConfig(),
): Pool {
  return new Pool(config);
}
