import { Inject, Injectable } from "@nestjs/common";
import type { Pool, QueryConfig, QueryResultRow } from "pg";

import type {
  ManagementEventsRepositoryPort,
  PersistManagementEventInput,
  RecordManagementEventResult,
} from "../../operations/operations.interfaces.js";
import { DRIZZLE_DB, PG_POOL } from "../database.tokens.js";
import { storable } from "../storable-text.js";
import type { DrizzleDatabase } from "../drizzle-client.js";
import { RepositorySupport, toIsoTimestamp } from "./repository-support.js";

type RecordedEventRow = {
  id: string;
  occurrences: number;
  first_seen_at: string | Date;
  notified: boolean;
};

const STATEMENT_TIMEOUT_MS = 3_000;
const LOCK_TIMEOUT_MS = 2_000;
/** Client-side, for a connection that is dead rather than slow. */
const QUERY_TIMEOUT_MS = 4_000;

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

  /**
   * The pool is shared with polling and publishing and has no statement
   * timeout. Journal queries carry their own, so that a blocked one gives its
   * connection back instead of holding it.
   */
  private async bounded<T extends QueryResultRow>(
    text: string,
    values: unknown[],
  ): Promise<T[]> {
    const client = await this.pool.connect();
    let failure: Error | undefined;
    const run = (statement: string, parameters?: unknown[]) =>
      client.query<T>({
        text: statement,
        values: parameters,
        query_timeout: QUERY_TIMEOUT_MS,
      } as QueryConfig);
    try {
      await run("begin");
      await run(`set local statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
      await run(`set local lock_timeout = ${LOCK_TIMEOUT_MS}`);
      const result = await run(text, values);
      await run("commit");
      return result.rows;
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      // A failed connection is closed, which also rolls the transaction back.
      client.release(failure);
    }
  }

  recordManagementEvent(
    input: PersistManagementEventInput,
  ): Promise<RecordManagementEventResult> {
    return this.operation("Record management event", async () => {
      const rows = await this.bounded<RecordedEventRow>(
        `insert into management.events
           (fingerprint, kind, source, code, message, stack)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (fingerprint) where resolved_at is null
         do update set
           occurrences = management.events.occurrences + 1,
           last_seen_at = greatest(management.events.last_seen_at, clock_timestamp())
         returning id, occurrences, first_seen_at, notified_at is not null as notified`,
        [
          input.fingerprint,
          input.kind,
          input.source,
          input.code,
          storable(input.message),
          storable(input.stack),
        ],
      );
      const row = this.one(rows, "Record management event");
      return {
        id: row.id,
        isNew: row.occurrences === 1,
        notified: row.notified,
        firstSeenAt: toIsoTimestamp(row.first_seen_at),
      };
    });
  }

  /**
   * Read here rather than through the settings repository, whose queries are
   * unbounded: a journal write must never hold a connection of the shared pool.
   */
  findNotificationChat(channelId: string): Promise<number | null> {
    return this.operation("Find notification chat", async () => {
      const rows = await this.bounded<{ review_chat_id: number | null }>(
        `select review_chat_id
         from public.news_bot_settings
         where telegram_channel_id = $1`,
        [channelId],
      );
      return rows[0]?.review_chat_id ?? null;
    });
  }

  claimManagementEventNotification(id: string): Promise<boolean> {
    return this.operation("Claim management event notification", async () => {
      const rows = await this.bounded<{ id: string }>(
        `update management.events
         set notify_claimed_at = clock_timestamp()
         where id = $1 and notified_at is null
           and (notify_claimed_at is null
             or notify_claimed_at < clock_timestamp() - interval '5 minutes')
         returning id`,
        [id],
      );
      return rows.length === 1;
    });
  }

  markManagementEventNotified(id: string): Promise<boolean> {
    return this.operation("Mark management event notified", async () => {
      const rows = await this.bounded<{ id: string }>(
        `update management.events
         set notified_at = now()
         where id = $1 and notified_at is null
         returning id`,
        [id],
      );
      return rows.length === 1;
    });
  }
}
