import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgSchema,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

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

export type ManagementEventKind = "error" | "dispute";

export const managementEvents = managementSchema.table(
  "events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    fingerprint: text("fingerprint").notNull(),
    kind: text("kind").$type<ManagementEventKind>().notNull(),
    source: text("source").notNull(),
    code: text("code").notNull(),
    message: text("message").notNull(),
    stack: text("stack"),
    occurrences: integer("occurrences").default(1).notNull(),
    firstSeenAt: timestampWithTimezone("first_seen_at").defaultNow().notNull(),
    lastSeenAt: timestampWithTimezone("last_seen_at").defaultNow().notNull(),
    notifyClaimedAt: timestampWithTimezone("notify_claimed_at"),
    notifiedAt: timestampWithTimezone("notified_at"),
    readAt: timestampWithTimezone("read_at"),
    issueNumber: integer("issue_number"),
    resolvedAt: timestampWithTimezone("resolved_at"),
  },
  (table) => [
    check("events_kind_check", sql`${table.kind} in ('error', 'dispute')`),
    check("events_occurrences_check", sql`${table.occurrences} > 0`),
    check(
      "events_read_issue_check",
      sql`${table.readAt} is null or ${table.issueNumber} is not null`,
    ),
    uniqueIndex("events_unresolved_fingerprint_idx")
      .on(table.fingerprint)
      .where(sql`${table.resolvedAt} is null`),
    index("events_unread_idx")
      .on(table.firstSeenAt, table.id)
      .where(sql`${table.readAt} is null and ${table.resolvedAt} is null`),
  ],
).enableRLS();
