import { sql } from "drizzle-orm";
import { check, index, pgSchema, text, uuid } from "drizzle-orm/pg-core";

import { timestampWithTimezone } from "./common.js";

/**
 * Operational records about the bot itself, kept apart from the news tables.
 *
 * Not in `registry.ts`: that list is the drift check's picture of `public`.
 * checks/integration/agent-runs.ts exercises this table against PostgreSQL.
 */
export const managementSchema = pgSchema("management");

export type AgentRunStatus = "running" | "succeeded" | "failed";

export const agentRuns = managementSchema.table(
  "agent_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    kind: text("kind").notNull(),
    reference: text("reference"),
    status: text("status").$type<AgentRunStatus>().default("running").notNull(),
    outcome: text("outcome"),
    errorCode: text("error_code"),
    startedAt: timestampWithTimezone("started_at").defaultNow().notNull(),
    finishedAt: timestampWithTimezone("finished_at"),
  },
  (table) => [
    check("agent_runs_status_check", sql`${table.status} in ('running', 'succeeded', 'failed')`),
    index("agent_runs_started_idx").on(table.startedAt.desc()),
  ],
).enableRLS();
