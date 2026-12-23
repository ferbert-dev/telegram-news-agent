import { Inject, Injectable } from "@nestjs/common";
import type { Pool } from "pg";

import type {
  ManagementEventsRepositoryPort,
  PersistManagementEventInput,
  RecordManagementEventResult,
} from "../../operations/operations.interfaces.js";
import { DRIZZLE_DB, PG_POOL } from "../database.tokens.js";
import type { DrizzleDatabase } from "../drizzle-client.js";
import { RepositorySupport, toIsoTimestamp } from "./repository-support.js";

type RecordedEventRow = {
  id: string;
  occurrences: number;
  first_seen_at: string | Date;
};

@Injectable()
export class ManagementEventsRepository
  extends RepositorySupport
  implements ManagementEventsRepositoryPort
{
  constructor(
    @Inject(PG_POOL) pool: Pool,
    @Inject(DRIZZLE_DB) database: DrizzleDatabase,
  ) {
    super(pool, database);
  }

  recordManagementEvent(
    input: PersistManagementEventInput,
  ): Promise<RecordManagementEventResult> {
    return this.operation("Record management event", async () => {
      const result = await this.pool.query<RecordedEventRow>(
        `insert into management.events
           (fingerprint, kind, source, code, message, stack)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (fingerprint) where resolved_at is null
         do update set
           occurrences = management.events.occurrences + 1,
           last_seen_at = now()
         returning id, occurrences, first_seen_at`,
        [
          input.fingerprint,
          input.kind,
          input.source,
          input.code,
          input.message,
          input.stack,
        ],
      );
      const row = this.one(result.rows, "Record management event");
      return {
        id: row.id,
        isNew: row.occurrences === 1,
        firstSeenAt: toIsoTimestamp(row.first_seen_at),
      };
    });
  }

  markManagementEventNotified(id: string): Promise<boolean> {
    return this.operation("Mark management event notified", async () => {
      const result = await this.pool.query<{ id: string }>(
        `update management.events
         set notified_at = now()
         where id = $1 and notified_at is null
         returning id`,
        [id],
      );
      return result.rows.length === 1;
    });
  }
}
