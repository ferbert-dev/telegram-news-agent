import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";

import { Pool } from "pg";

import { createDrizzleDatabase } from "../../src/database/drizzle-client.js";
import { TelegramPanelRepository } from "../../src/telegram/telegram-panel-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION === "1";
const connectionString = process.env.DATABASE_TEST_URL ?? process.env.DATABASE_URL;

test(
  "the panel reads this chat's open draft, this channel's posts and the error journal",
  { skip: !enabled || !connectionString },
  async () => {
    const pool = new Pool({ connectionString, max: 2 });
    const panel = new TelegramPanelRepository(pool, createDrizzleDatabase(pool));
    const suffix = randomUUID().replaceAll("-", "");
    const channel = `@panel_${suffix}`;
    const chatId = 7_001;
    const sessionId = randomBytes(24).toString("hex");
    const source = `panel_check_${suffix.slice(0, 12)}`;
    let articleId = "";
    try {
      articleId = (
        await pool.query(
          `insert into public.articles (canonical_url, title, content_hash, status, metadata)
           values ($1, 'Panel', $2, 'drafted', '{}'::jsonb) returning id`,
          [`https://panel.test/${suffix}`, suffix],
        )
      ).rows[0].id;
      const draftId = (
        await pool.query(
          "insert into public.drafts (article_id, body, status) values ($1, 'Panel draft', 'review') returning id",
          [articleId],
        )
      ).rows[0].id;
      await pool.query(
        `insert into public.telegram_review_sessions
           (id, draft_id, telegram_channel_id, control_chat_id, preview_message_id, requested_by, expires_at)
         values ($1, $2, $3, $4, 55, 9001, now() + interval '1 hour')`,
        [sessionId, draftId, channel, chatId],
      );

      assert.deepEqual(await panel.findPendingReview(channel, chatId), {
        sessionId,
        previewMessageId: 55,
        body: "Panel draft",
        waiting: 1,
      });
      assert.equal(await panel.findDraftStatus(draftId), "review");
      assert.equal(await panel.findDraftStatus(randomUUID()), null);
      assert.equal(await panel.findPendingReview(channel, chatId + 1), null);
      assert.equal(await panel.findPendingReview(`${channel}_other`, chatId), null);
      assert.equal(await panel.findReviewMessageId(sessionId, chatId), 55);
      assert.equal(await panel.findReviewMessageId(sessionId, chatId + 1), null);

      await pool.query(
        "update public.telegram_review_sessions set created_at = now() - interval '2 days', expires_at = now() - interval '1 day' where id = $1",
        [sessionId],
      );
      assert.equal(await panel.findPendingReview(channel, chatId), null);

      await pool.query(
        `insert into public.published_posts
           (draft_id, article_id, telegram_channel_id, telegram_message_id, message_text)
         values ($1, $2, $3, 90, 'Panel post')`,
        [draftId, articleId, channel],
      );
      const [post] = await panel.listRecentPosts(channel, 5);
      assert.equal(post.messageId, 90);
      assert.equal(post.text, "Panel post");
      assert.match(post.publishedAt, /^\d{4}-.*Z$/);

      const before = await panel.countUnresolvedEvents();
      const insertEvent = (code: string, age: string, resolved: boolean) =>
        pool.query(
          `insert into management.events
             (fingerprint, kind, source, code, message, first_seen_at, last_seen_at, resolved_at)
           values ($1, 'error', $2, $3, 'm', now() - $4::interval, now() - $4::interval,
                   case when $5::boolean then now() end)`,
          [randomBytes(32).toString("hex"), source, code, age, resolved],
        );
      await insertEvent("old_open", "30 days", false);
      await insertEvent("old_fixed", "30 days", true);
      await insertEvent("new_fixed", "1 hour", true);
      assert.equal(await panel.countUnresolvedEvents(), before + 1);
      const since = new Date(Date.now() - 7 * 86_400_000);
      const all = await panel.listEvents(since, 1_000);
      assert.equal(all.total, all.events.length);
      assert.equal((await panel.listEvents(since, 1)).total, all.total);
      const events = all.events.filter((event) => event.source === source);
      assert.deepEqual(
        events.map(({ code, resolved }) => [code, resolved]),
        [["old_open", false], ["new_fixed", true]],
      );
    } finally {
      await pool.query("delete from management.events where source = $1", [source]);
      if (articleId) {
        await pool.query("delete from public.published_posts where article_id = $1", [articleId]);
        await pool.query("delete from public.telegram_review_sessions where id = $1", [sessionId]);
        await pool.query("delete from public.drafts where article_id = $1", [articleId]);
        await pool.query("delete from public.articles where id = $1", [articleId]);
      }
      await pool.end();
    }
  },
);
