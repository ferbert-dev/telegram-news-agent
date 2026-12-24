import { Inject, Injectable } from "@nestjs/common";
import { and, count, desc, eq, gt, gte, isNull, or, sql } from "drizzle-orm";
import type { Pool } from "pg";

import { DRIZZLE_DB, PG_POOL } from "../database/database.tokens.js";
import type { DrizzleDatabase } from "../database/drizzle-client.js";
import {
  RepositorySupport,
  toIsoTimestamp,
} from "../database/repositories/repository-support.js";
import { drafts, publishedPosts } from "../database/schema/editorial.js";
import { managementEvents } from "../database/schema/management.js";
import { telegramReviewSessions } from "../database/schema/telegram.js";
import type {
  TelegramPanelEvent,
  TelegramPanelPendingReview,
  TelegramPanelPersistence,
  TelegramPanelPost,
} from "./telegram-panel.contracts.js";

/** Rows that match before the limit is applied. */
const TOTAL = sql<number>`(count(*) over ())::int`;

/** Read-only: the owner panel changes nothing through this class. */
@Injectable()
export class TelegramPanelRepository
  extends RepositorySupport
  implements TelegramPanelPersistence
{
  constructor(
    @Inject(PG_POOL) pool: Pool,
    @Inject(DRIZZLE_DB) database: DrizzleDatabase,
  ) {
    super(pool, database);
  }

  async findPendingReview(
    channelId: string,
    chatId: number,
  ): Promise<TelegramPanelPendingReview | null> {
    const rows = await this.operation("Find pending panel review", () =>
      this.database
        .select({
          sessionId: telegramReviewSessions.id,
          previewMessageId: telegramReviewSessions.previewMessageId,
          body: drafts.body,
          waiting: TOTAL,
        })
        .from(telegramReviewSessions)
        .innerJoin(drafts, eq(drafts.id, telegramReviewSessions.draftId))
        .where(
          and(
            eq(telegramReviewSessions.controlChatId, chatId),
            // Sessions older than the channel column have none.
            or(
              eq(telegramReviewSessions.telegramChannelId, channelId.trim()),
              isNull(telegramReviewSessions.telegramChannelId),
            ),
            isNull(telegramReviewSessions.decision),
            gt(telegramReviewSessions.expiresAt, sql`now()`),
            eq(drafts.status, "review"),
          ),
        )
        .orderBy(desc(telegramReviewSessions.createdAt))
        .limit(1),
    );
    return rows[0] ?? null;
  }

  async findReviewMessageId(
    sessionId: string,
    chatId: number,
  ): Promise<number | null> {
    const rows = await this.operation("Find panel review message", () =>
      this.database
        .select({ messageId: telegramReviewSessions.previewMessageId })
        .from(telegramReviewSessions)
        .where(
          and(
            eq(telegramReviewSessions.id, sessionId),
            eq(telegramReviewSessions.controlChatId, chatId),
          ),
        )
        .limit(1),
    );
    return rows[0]?.messageId ?? null;
  }

  async listRecentPosts(
    channelId: string,
    limit: number,
  ): Promise<TelegramPanelPost[]> {
    const rows = await this.operation("List recent panel posts", () =>
      this.database
        .select({
          messageId: publishedPosts.telegramMessageId,
          publishedAt: publishedPosts.publishedAt,
          text: publishedPosts.messageText,
        })
        .from(publishedPosts)
        .where(eq(publishedPosts.telegramChannelId, channelId.trim()))
        .orderBy(desc(publishedPosts.publishedAt))
        .limit(limit),
    );
    return rows.map((row) => ({
      ...row,
      publishedAt: toIsoTimestamp(row.publishedAt),
    }));
  }

  async listEvents(
    since: Date,
    limit: number,
  ): Promise<{ events: TelegramPanelEvent[]; total: number }> {
    const rows = await this.operation("List panel events", () =>
      this.database
        .select({
          kind: managementEvents.kind,
          source: managementEvents.source,
          code: managementEvents.code,
          occurrences: managementEvents.occurrences,
          lastSeenAt: managementEvents.lastSeenAt,
          issueNumber: managementEvents.issueNumber,
          resolvedAt: managementEvents.resolvedAt,
          total: TOTAL,
        })
        .from(managementEvents)
        .where(
          or(
            isNull(managementEvents.resolvedAt),
            gte(managementEvents.lastSeenAt, since.toISOString()),
          ),
        )
        .orderBy(
          sql`${managementEvents.resolvedAt} is not null`,
          desc(managementEvents.lastSeenAt),
        )
        .limit(limit),
    );
    return {
      events: rows.map(({ resolvedAt, total: _total, ...row }) => ({
        ...row,
        lastSeenAt: toIsoTimestamp(row.lastSeenAt),
        resolved: resolvedAt !== null,
      })),
      total: rows[0]?.total ?? 0,
    };
  }

  async findDraftStatus(draftId: string): Promise<string | null> {
    const rows = await this.operation("Find panel draft status", () =>
      this.database
        .select({ status: drafts.status })
        .from(drafts)
        .where(eq(drafts.id, draftId))
        .limit(1),
    );
    return rows[0]?.status ?? null;
  }

  async countUnresolvedEvents(): Promise<number> {
    const rows = await this.operation("Count unresolved panel events", () =>
      this.database
        .select({ value: count() })
        .from(managementEvents)
        .where(isNull(managementEvents.resolvedAt)),
    );
    return rows[0]?.value ?? 0;
  }
}
