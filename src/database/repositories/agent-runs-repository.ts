import { Inject, Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import type { Pool } from "pg";

import type {
  AgentRunsRepositoryPort,
  FinishAgentRunInput,
  StartAgentRunInput,
} from "../../operations/operations.interfaces.js";
import { DRIZZLE_DB, PG_POOL } from "../database.tokens.js";
import type { DrizzleDatabase } from "../drizzle-client.js";
import { agentRuns } from "../schema/management.js";
import { RepositorySupport } from "./repository-support.js";

@Injectable()
export class AgentRunsRepository
  extends RepositorySupport
  implements AgentRunsRepositoryPort
{
  constructor(
    @Inject(PG_POOL) pool: Pool,
    @Inject(DRIZZLE_DB) database: DrizzleDatabase,
  ) {
    super(pool, database);
  }

  startAgentRun(input: StartAgentRunInput): Promise<string> {
    return this.operation("Start agent run", async () => {
      const [row] = await this.database
        .insert(agentRuns)
        .values({ kind: input.kind, reference: input.reference ?? null })
        .returning({ id: agentRuns.id });
      if (!row) throw new Error("no row was returned");
      return row.id;
    });
  }

  finishAgentRun(input: FinishAgentRunInput): Promise<boolean> {
    return this.operation("Finish agent run", async () => {
      const rows = await this.database
        .update(agentRuns)
        .set({
          status: input.status,
          outcome: input.outcome ?? null,
          errorCode: input.errorCode ?? null,
          finishedAt: sql`now()`,
        })
        // A run finishes once; a late second answer must not rewrite it.
        .where(and(eq(agentRuns.id, input.id), eq(agentRuns.status, "running")))
        .returning({ id: agentRuns.id });
      return rows.length === 1;
    });
  }
}
