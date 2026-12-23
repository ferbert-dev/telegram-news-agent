-- A durable, redacted journal for operational failures and disputes.
-- Raw provider responses and credentials never belong here; the application
-- redacts and bounds message and stack before inserting them.
create table management.events (
  id uuid primary key default gen_random_uuid(),
  fingerprint text not null
    check (fingerprint ~ '^[0-9a-f]{64}$'),
  kind text not null
    check (kind in ('error', 'dispute')),
  source text not null
    check (source ~ '^[a-z0-9][a-z0-9._:-]{0,63}$'),
  code text not null
    check (code ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  message text not null
    check (char_length(message) between 1 and 4096),
  stack text
    check (stack is null or char_length(stack) between 1 and 16384),
  occurrences integer not null default 1
    check (occurrences > 0),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  notify_claimed_at timestamptz,
  notified_at timestamptz,
  read_at timestamptz,
  issue_number integer
    check (issue_number is null or issue_number > 0),
  resolved_at timestamptz,
  check (last_seen_at >= first_seen_at),
  check (read_at is null or issue_number is not null)
);

-- A resolved incident may recur as a fresh row, but concurrent recordings of
-- the same active incident converge on one counter.
create unique index events_unresolved_fingerprint_idx
  on management.events (fingerprint)
  where resolved_at is null;

create index events_unread_idx
  on management.events (first_seen_at, id)
  where read_at is null and resolved_at is null;

alter table management.events enable row level security;
revoke all on table management.events from anon, authenticated;
grant select, insert, update on table management.events to service_role;
