import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { Pool } from "pg";

import { createDrizzleDatabase } from "../../src/database/drizzle-client.js";
import { TelegramCheckpointsRepository } from "../../src/telegram/telegram-checkpoints-repository.js";
import { TelegramNewsJobsRepository } from "../../src/telegram/telegram-news-jobs-repository.js";
import { TelegramUpdatesRepository } from "../../src/telegram/telegram-updates-repository.js";
import { TypedNewsJobWorkflowAdapter } from "../../src/telegram/typed-news-job-workflow.adapter.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION === "1";
const connectionString =
  process.env.DATABASE_TEST_URL ?? process.env.DATABASE_URL;

async function waitForBlockedSave(pool: Pool, settled: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    assert.equal(settled(), false, "the save did not wait for the takeover");
    const { rows } = await pool.query(
      `select 1 from pg_catalog.pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'
         and query like '%save_telegram_news_job_checkpoint%'`,
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail("the save never reached the lock");
}

test(
  "a /news worker that lost its claim cannot overwrite the checkpoint of the worker that took over",
  { skip: !enabled || !connectionString },
  async () => {
    const pool = new Pool({ connectionString, max: 4 });
    const database = createDrizzleDatabase(pool);
    const updates = new TelegramUpdatesRepository(pool, database);
    const jobs = new TelegramNewsJobsRepository(pool, database);
    const checkpoints = new TelegramCheckpointsRepository(pool, database);
    const suffix = randomUUID().replaceAll("-", "");
    const channelId = `@fenced_${suffix}`;
    const updateId = Date.now() * 10;
    const articleIds: string[] = [];
    const draftIds: string[] = [];

    const createDraft = async (name: string) => {
      const article = await pool.query<{ id: string }>(
        `insert into public.articles (
           canonical_url, title, content_hash, status, metadata
         ) values ($1, $2, $3, 'drafted', '{}'::jsonb)
         returning id`,
        [`https://fencing.test/${suffix}/${name}`, name, `${suffix}-${name}`],
      );
      articleIds.push(article.rows[0].id);
      const draft = await pool.query<{ id: string }>(
        `insert into public.drafts (article_id, body, status)
         values ($1, $2, 'review') returning id`,
        [article.rows[0].id, `${name} draft`],
      );
      draftIds.push(draft.rows[0].id);
      return draft.rows[0].id;
    };

    // Everything outside the database is faked; generation can be held back.
    const worker = (draftId: string, preview: string, hold?: Promise<void>) => {
      let started!: () => void;
      const generating = new Promise<void>((resolve) => (started = resolve));
      const adapter = new TypedNewsJobWorkflowAdapter({
        research: {
          execute: async () => ({
            selected: { article: {}, source: { is_primary: true }, candidate: {} },
          }),
        } as never,
        editorial: {
          generateReviewDraft: async () => {
            started();
            await hold;
            return {
              draft: { id: draftId },
              generation: { draft: { body: preview } },
            };
          },
        } as never,
        editorialPersistence: {} as never,
        checkpoints,
        pipelineLease: {
          acquire: async () => true,
          renew: async () => true,
          release: async () => true,
        } as never,
        ownerId: randomUUID(),
      });
      return { adapter, generating };
    };

    try {
      const update = await updates.claimTelegramUpdate({
        updateId,
        updateKind: "news_command",
      });
      assert.ok(update.claim_token);
      const queued = await jobs.enqueueTelegramNewsJob({
        updateId,
        updateClaimToken: update.claim_token,
        channelId,
        controlChatId: 9,
        requestedBy: 5,
        settingsSnapshot: {
          channelId,
          reviewChatId: 9,
          updatedBy: 5,
          approvalPolicy: "manual",
          languageCode: "en",
          topicCodes: ["world"],
          customTopics: [],
          excludedTopicCodes: [],
          scheduleIntervalMinutes: null,
          quietHoursEnabled: true,
          version: 1,
        },
      });
      const slowDraftId = await createDraft("slow");
      const currentDraftId = await createDraft("current");

      const slowJob = await jobs.claimNextTelegramNewsJob({
        claimToken: randomUUID(),
      });
      assert.equal(slowJob?.id, queued.id);
      let release!: () => void;
      const hold = new Promise<void>((resolve) => (release = resolve));
      const slow = worker(slowDraftId, "slow preview", hold);
      const slowRun = slow.adapter.run(slowJob!, {}).then(
        () => null,
        (error: unknown) => error,
      );
      await Promise.race([slow.generating, slowRun]);

      await pool.query(
        `update public.telegram_news_jobs
         set claimed_at = now() - interval '31 seconds' where id = $1`,
        [queued.id],
      );
      // The takeover is not committed yet when the old worker tries to save: the
      // row lock must hold that save back until the new token is visible.
      const takeover = await pool.connect();
      const currentToken = randomUUID();
      try {
        await takeover.query("begin");
        const { rows } = await takeover.query<{ id: string }>(
          "select id from public.claim_next_telegram_news_job($1, 30)",
          [currentToken],
        );
        assert.equal(rows[0]?.id, queued.id);
        let settled = false;
        const overlapping = checkpoints
          .saveTelegramNewsJobCheckpoint({
            jobId: queued.id,
            claimToken: slowJob!.claim_token,
            status: "no_candidates",
            draftId: null,
            preview: null,
            windowHours: null,
            publicationMessageId: null,
            settingsSnapshot: {},
          })
          .finally(() => (settled = true));
        await waitForBlockedSave(pool, () => settled);
        await takeover.query("commit");
        assert.equal(await overlapping, null);
      } finally {
        await takeover.query("rollback");
        takeover.release();
      }
      assert.equal(await checkpoints.getTelegramNewsCheckpoint(updateId), null);
      const currentJob = { ...slowJob!, claim_token: currentToken };
      const outcome = await worker(currentDraftId, "current preview").adapter.run(
        currentJob,
        {},
      );
      assert.equal(outcome.draftId, currentDraftId);

      // While the new worker still holds the claim, and again after it is done.
      release();
      assert.match(String(await slowRun), /claim was lost/);
      assert.ok(
        await jobs.recordTelegramNewsJobOutcome({
          jobId: queued.id,
          claimToken: currentJob.claim_token,
          outcomeStatus: "review_ready",
          draftId: currentDraftId,
        }),
      );
      for (const claimToken of [slowJob!.claim_token, currentJob.claim_token]) {
        assert.equal(
          await checkpoints.saveTelegramNewsJobCheckpoint({
            jobId: queued.id,
            claimToken,
            status: "no_candidates",
            draftId: null,
            preview: null,
            windowHours: null,
            publicationMessageId: null,
            settingsSnapshot: {},
          }),
          null,
        );
      }

      // Delivery refuses a checkpoint whose draft is not the job's, so this is
      // what decides whether the owner ever sees the draft.
      const saved = await checkpoints.getTelegramNewsCheckpoint(updateId);
      assert.equal(saved?.status, "review_ready");
      assert.equal(saved?.draft_id, currentDraftId);
      assert.equal(saved?.preview, "current preview");

      const rights = await pool.query<{ service: boolean; anon: boolean }>(`
        select has_function_privilege('service_role', oid, 'execute') as service,
               has_function_privilege('anon', oid, 'execute') as anon
        from pg_catalog.pg_proc
        where proname = 'save_telegram_news_job_checkpoint'`);
      assert.deepEqual(rights.rows, [{ service: true, anon: false }]);
    } finally {
      await pool.query(
        "delete from public.telegram_news_jobs where request_update_id = $1",
        [updateId],
      );
      await pool.query(
        "delete from public.telegram_updates where update_id = $1",
        [updateId],
      );
      await pool.query("delete from public.drafts where id = any($1::uuid[])", [draftIds]);
      await pool.query("delete from public.articles where id = any($1::uuid[])", [articleIds]);
      await pool.end();
    }
  },
);
