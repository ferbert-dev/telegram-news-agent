-- The bot's own operational records, apart from the news it works on.
--
-- A schema rather than a second database: the host has 952 MiB, and a second
-- PostgreSQL would cost memory for a separation this already gives.
create schema management;
revoke all on schema management from public;
grant usage on schema management to service_role;

-- One row per automated run. Replaces the Notion "Agent Runs" page, which the
-- scheduler had to create before it was allowed to publish anything.
create table management.agent_runs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (char_length(kind) between 1 and 64),
  reference text check (char_length(reference) between 1 and 128),
  status text not null default 'running'
    check (status in ('running', 'succeeded', 'failed')),
  outcome text check (char_length(outcome) between 1 and 64),
  error_code text check (char_length(error_code) between 1 and 512),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  check ((status = 'running') = (finished_at is null))
);

create index agent_runs_started_idx on management.agent_runs (started_at desc);

alter table management.agent_runs enable row level security;
revoke all on table management.agent_runs from anon, authenticated;
grant select, insert, update on table management.agent_runs to service_role;
