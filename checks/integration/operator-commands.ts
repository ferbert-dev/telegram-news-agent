import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Pool } from "pg";

const enabled = process.env.RUN_DATABASE_INTEGRATION === "1";
const connectionString =
  process.env.DATABASE_TEST_URL ?? process.env.DATABASE_URL;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fakeFetch = pathToFileURL(
  path.join(root, "checks/fixtures/operator-cli-fetch.mjs"),
).href;
const BOT_TOKEN = "000000:operator-cli-secret";

type Result = { code: number; stdout: string; stderr: string };
type Runtime = "legacy" | "typed";

/** Starts the real command with an environment that holds nothing real. */
function run(
  runtime: Runtime,
  cli: "sources" | "drafts",
  args: string[],
  env: Record<string, string | undefined>,
): Promise<Result> {
  const entry =
    runtime === "legacy"
      ? [`src/${cli}-cli.js`]
      : ["--import", "tsx", `src/composition/${cli}-cli.ts`];
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", fakeFetch, ...entry, ...args],
      {
        cwd: root,
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          DATABASE_URL: connectionString,
          NOTION_API_KEY: "test",
          NOTION_AGENT_RUNS_DATA_SOURCE_ID: "test",
          NOTION_PIPELINE_AGENT_PAGE_ID: "test",
          TELEGRAM_BOT_TOKEN: BOT_TOKEN,
          ...env,
        },
      },
      (error, stdout, stderr) =>
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
          stdout,
          stderr,
        }),
    );
  });
}

test(
  "The typed operator commands print, exit and write exactly as the frozen ones",
  { skip: !enabled || !connectionString },
  async (t) => {
    const pool = new Pool({ connectionString, max: 4 });
    const suffix = randomUUID().replaceAll("-", "");
    const channelId = `@operator_${suffix.slice(0, 20)}`;
    const env = { TELEGRAM_CHANNEL_ID: channelId };
    const startedAt = new Date();
    const articleIds: string[] = [];

    const draft = async (label: string, approved = true): Promise<string> => {
      const key = randomUUID();
      const {
        rows: [article],
      } = await pool.query<{ id: string }>(
        `insert into public.articles (canonical_url, title, content_hash, status)
         values ($1, $2, $3, 'drafted') returning id`,
        [
          `https://operator.test/${suffix}/${key}`,
          `Operator ${label}`,
          key,
        ],
      );
      articleIds.push(article.id);
      const {
        rows: [row],
      } = await pool.query<{ id: string }>(
        `insert into public.drafts (article_id, body, status)
         values ($1, $2, 'review') returning id`,
        [article.id, `Headline ${label}\n\nBody of ${label}.`],
      );
      if (approved) await pool.query("select public.approve_draft($1)", [row.id]);
      return row.id;
    };

    const draftState = async (id: string) => {
      const { rows } = await pool.query(
        `select d.status, d.reviewer_notes, d.approved_at is not null as approved,
                p.telegram_message_id, p.message_text, p.metadata,
                b.classification, b.reason_code, b.topic_code, b.publication_path,
                b.provider, b.model, b.prompt_version,
                (select count(*)::int from public.ai_usage_events u
                  where u.article_id = d.article_id) as usage_events
           from public.drafts d
           left join public.published_posts p on p.draft_id = d.id
           left join public.publication_policy_blocks b on b.draft_id = d.id
          where d.id = $1`,
        [id],
      );
      return rows[0] as { status: string; classification: string | null };
    };

    /** Runs a command once per runtime, each on its own twin of the draft. */
    const compareOnTwins = async (
      args: (id: string) => string[],
      expected: { code: number; status: string; output: RegExp },
      options: {
        approved?: boolean;
        env?: Record<string, string | undefined>;
        prepare?: (id: string) => Promise<unknown>;
      } = {},
    ) => {
      const onTwin = async (runtime: Runtime) => {
        const id = await draft("twin", options.approved);
        await options.prepare?.(id);
        const result = await run(runtime, "drafts", args(id), {
          ...env,
          ...options.env,
        });
        const text = result.stdout + result.stderr;
        assert.match(text, expected.output, runtime);
        assert.ok(!text.includes(BOT_TOKEN));
        assert.equal(result.code, expected.code, runtime);
        const state = await draftState(id);
        assert.equal(state.status, expected.status, runtime);
        return {
          code: result.code,
          stdout: result.stdout.replaceAll(id, "<id>"),
          // The frozen provider layer logs a refused key twice, the typed one
          // once. That is its own diagnostic line, not the command's output.
          stderr: result.stderr
            .replaceAll(id, "<id>")
            .replace(/^\{"event":"ai_provider_failed".*\n/gm, ""),
          state,
        };
      };
      const [legacy, typed] = await Promise.all([onTwin("legacy"), onTwin("typed")]);
      assert.deepEqual(typed, legacy);
      return typed.state;
    };

    const compare = async (
      cli: "sources" | "drafts",
      args: string[],
      code: number,
      overrides: Record<string, string | undefined> = {},
    ): Promise<Result> => {
      const [legacy, typed] = await Promise.all([
        run("legacy", cli, args, { ...env, ...overrides }),
        run("typed", cli, args, { ...env, ...overrides }),
      ]);
      assert.deepEqual(typed, legacy, `${cli} ${args.join(" ")}`);
      assert.equal(typed.code, code, typed.stderr);
      return typed;
    };

    const claim = (id: string) =>
      pool.query("select public.claim_draft_for_publication($1, $2)", [id, channelId]);

    try {
      await pool.query("select public.get_or_create_news_settings($1, $2, $3)", [
        channelId,
        820_000_000_001,
        820_000_000_002,
      ]);

      await t.test("sources", async () => {
        const add = async (runtime: Runtime, extra: string[]) => {
          const feed = `https://operator.test/${suffix}/${runtime}.xml`;
          const result = await run(
            runtime,
            "sources",
            ["add", "--name", `Feed ${suffix}`, "--feed", feed, ...extra],
            env,
          );
          assert.equal(result.code, 0, result.stderr);
          const { rows } = await pool.query(
            "select * from public.sources where feed_url = $1",
            [feed],
          );
          assert.equal(rows.length, 1);
          const { id, feed_url, created_at, updated_at, ...rest } = rows[0];
          assert.equal(result.stdout, `Saved source ${id}: Feed ${suffix}\n`);
          return { id: id as string, rest };
        };
        assert.deepEqual((await add("typed", [])).rest, (await add("legacy", [])).rest);
        const extra = ["--type", "api", "--homepage", "https://home.test/a", "--score", "91", "--primary"];
        const typed = await add("typed", extra);
        assert.deepEqual(typed.rest, (await add("legacy", extra)).rest);

        await compare("sources", ["disable", "--id", typed.id], 0);
        await pool.query(
          "update public.sources set disabled_until = '2099-01-02T03:04:05Z', consecutive_failures = 3 where id = $1",
          [typed.id],
        );
        const listed = await compare("sources", ["list"], 0);
        assert.match(
          listed.stdout,
          new RegExp(`^${typed.id}\tFeed ${suffix}\tapi\tdisabled\tquarantined-until=2099-01-02T03:04:05.000Z\tfailures=3\ttopics=\thttps://`, "m"),
        );
        await compare("sources", ["enable", "--id", typed.id], 0);
        await compare("sources", ["enable", "--id", randomUUID()], 1);
        await compare("sources", ["enable", "--id", "not-a-uuid"], 1);
      });

      await t.test("drafts that are only read", async () => {
        const id = await draft("listed", false);
        assert.match(
          (await compare("drafts", ["list"], 0)).stdout,
          new RegExp(`^${id}\treview\tOperator listed$`, "m"),
        );
        await compare("drafts", ["list", "--status", "approved"], 0);
        await compare("drafts", ["list", "--status", "nonsense"], 0);
        assert.equal(
          (await compare("drafts", ["preview", "--id", id], 0)).stdout,
          "[review] Operator listed\n---\nHeadline listed\n\nBody of listed.\n---\n",
        );
        await compare("drafts", ["preview", "--id", randomUUID()], 1);
      });

      await t.test("drafts that change state", async () => {
        const review = { approved: false };
        await compareOnTwins((id) => ["approve", "--id", id], { code: 0, status: "approved", output: /^Approved draft/ }, review);
        await compareOnTwins((id) => ["reject", "--id", id, "--reason", "Too thin"], { code: 0, status: "rejected", output: /^Rejected draft/ }, review);
        await compareOnTwins((id) => ["publish", "--id", id], { code: 1, status: "review", output: /not publishable/ }, review);

        const publish = (id: string) => ["publish", "--id", id];
        await compareOnTwins(publish, { code: 1, status: "approved", output: /^Telegram rejected the publication; draft was released/ }, { env: { FAKE_TELEGRAM: "reject" } });
        await compareOnTwins(publish, { code: 1, status: "publishing", output: /^Telegram publication outcome is unresolved; draft remains/ }, { env: { FAKE_TELEGRAM: "drop" } });
        await compareOnTwins(publish, { code: 1, status: "approved", output: /^TELEGRAM_BOT_TOKEN is required/ }, { env: { TELEGRAM_BOT_TOKEN: undefined } });

        const reconcile = { prepare: claim };
        await compareOnTwins((id) => ["reconcile-not-sent", "--id", id, "--confirm", "TELEGRAM_NOT_SENT"], { code: 0, status: "approved", output: /^Released draft/ }, reconcile);
        await compareOnTwins((id) => ["reconcile-not-sent", "--id", id, "--confirm", "yes"], { code: 1, status: "publishing", output: /must be exactly/ }, reconcile);
        await compareOnTwins((id) => ["reconcile-sent", "--id", id, "--message-id", "x"], { code: 1, status: "publishing", output: /positive Telegram message ID/ }, reconcile);
      });

      // A message id is unique per channel, so these take turns on it.
      const releaseMessageIds = () =>
        pool.query("delete from public.published_posts where telegram_channel_id = $1", [channelId]);
      await t.test("drafts that reach the channel", async () => {
        const accept = { env: { FAKE_TELEGRAM: "accept" } };
        for (const command of [
          { args: ["publish"], prepare: undefined, line: "Published Telegram message 4242.\n" },
          { args: ["reconcile-sent", "--message-id", "4242"], prepare: claim, line: "Recorded confirmed Telegram message 4242.\n" },
        ]) {
          const states = [];
          for (const runtime of ["legacy", "typed"] as const) {
            await releaseMessageIds();
            const id = await draft("sent");
            await command.prepare?.(id);
            const result = await run(runtime, "drafts", [...command.args, "--id", id], { ...env, ...accept.env });
            assert.deepEqual(result, { code: 0, stdout: command.line, stderr: "" }, runtime);
            states.push(await draftState(id));
            assert.equal(
              (await compare("drafts", ["publish", "--id", id], 0)).stdout,
              "Draft was already published as message 4242.\n",
            );
          }
          assert.deepEqual(states[1], states[0]);
          assert.equal(states[1].status, "published");
        }
        // The id is still taken, so the message is accepted and cannot be saved.
        await compareOnTwins((id) => ["publish", "--id", id], { code: 1, status: "publishing", output: /^Telegram publication outcome is unresolved after the message was accepted/ }, accept);
      });

      await t.test("a channel with an excluded topic", async () => {
        await pool.query(
          "update public.news_bot_settings set excluded_topic_codes = array['war_conflict']::text[] where telegram_channel_id = $1",
          [channelId],
        );
        // The draft stays approved: a missing key is no verdict on its text.
        await compareOnTwins((id) => ["publish", "--id", id], { code: 1, status: "approved", output: /^No AI provider is configured/ });

        const answer = (relation: string) => ({
          env: {
            OPENAI_API_KEY: "test",
            FAKE_TOPIC_RELATION: relation,
            FAKE_TELEGRAM: "reject",
          },
        });
        for (const [relation, classification] of [
          ["main_subject", "main_subject"],
          ["uncertain", "uncertain"],
          ["unauthorized", "classifier_error"],
        ]) {
          const state = await compareOnTwins((id) => ["publish", "--id", id], { code: 0, status: "rejected", output: /was blocked by the excluded-topic policy/ }, answer(relation));
          assert.equal(state.classification, classification);
        }
        // Allowed after the check: the command goes on to Telegram.
        await compareOnTwins((id) => ["publish", "--id", id], { code: 1, status: "approved", output: /Telegram rejected the publication/ }, answer("unrelated"));

        const { rows } = await pool.query<{ draft_id: string }>(
          "select draft_id from public.publication_policy_blocks where telegram_channel_id = $1 limit 1",
          [channelId],
        );
        await compare("drafts", ["publish", "--id", rows[0].draft_id], 0);
      });

      await t.test("arguments", async () => {
        const invalid: ["sources" | "drafts", string[]][] = [
          ["sources", []],
          ["sources", ["add"]],
          ["sources", ["add", "--name", "--feed"]],
          ["sources", ["add", "--name", "A", "--feed", "http://127.0.0.1/feed"]],
          ["sources", ["add", "--name", "A", "--feed", "nonsense"]],
          ["sources", ["add", "--name", "A", "--feed", "https://a.test/f", "--score", "101"]],
          ["sources", ["add", "--name", "A", "--feed", "https://a.test/f", "--type", "atom"]],
          ["drafts", []],
          ["drafts", ["nonsense", "--id", "1"]],
          ["drafts", ["list", "--status"]],
        ];
        for (const [cli, args] of invalid) await compare(cli, args, 1);
        await compare("drafts", ["list"], 1, { DATABASE_URL: undefined });
      });

      await t.test("the run record names commands and ids, never typed text", async () => {
        const { rows } = await pool.query<{
          kind: string;
          reference: string;
          status: string;
          outcome: string | null;
        }>(
          "select kind, reference, status, outcome from management.agent_runs where started_at >= $1 and kind like 'operator_%'",
          [startedAt],
        );
        const uuid = "[0-9a-f-]{36}";
        for (const row of rows) {
          assert.match(row.reference, new RegExp(`^(invalid|[a-z-]+( ${uuid})?)$`));
          assert.notEqual(row.status, "running");
        }
        assert.ok(rows.some((row) => row.kind === "operator_drafts" && row.outcome === "published"));
        assert.ok(rows.some((row) => row.kind === "operator_sources" && row.status === "failed"));
      });
    } finally {
      const cleanup: [string, unknown[]][] = [
        ["delete from public.publication_policy_blocks where telegram_channel_id = $1", [channelId]],
        ["delete from public.ai_usage_events where article_id = any($1::uuid[])", [articleIds]],
        ["delete from public.published_posts where telegram_channel_id = $1", [channelId]],
        ["delete from public.news_bot_settings where telegram_channel_id = $1", [channelId]],
        ["delete from public.articles where id = any($1::uuid[])", [articleIds]],
        ["delete from public.sources where feed_url like $1", [`https://operator.test/${suffix}/%`]],
        ["delete from management.agent_runs where started_at >= $1 and kind like 'operator_%'", [startedAt]],
      ];
      for (const [sql, values] of cleanup) await pool.query(sql, values).catch(() => {});
      await pool.end();
    }
  },
);
