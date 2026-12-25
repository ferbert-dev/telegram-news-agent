-- A /news worker that lost its claim could still overwrite the checkpoint saved
-- by the worker that took the job over. This function saves a checkpoint only
-- for the current execution claim and returns no row for any other one.
--
-- Additive: the previous version keeps writing the table directly.
create function public.save_telegram_news_job_checkpoint(
  p_job_id uuid,
  p_claim_token uuid,
  p_status text,
  p_draft_id uuid,
  p_preview text,
  p_window_hours integer,
  p_publication_message_id bigint,
  p_settings_snapshot jsonb
)
returns setof public.telegram_news_request_checkpoints
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_update_id bigint;
begin
  -- The row lock serialises this save with a takeover. A takeover skips the
  -- locked row and retries on a later poll; a save that comes second waits,
  -- then sees the new token and returns no row.
  select jobs.request_update_id into v_update_id
  from public.telegram_news_jobs as jobs
  where jobs.id = p_job_id
    and jobs.status = 'processing'
    and jobs.claim_token = p_claim_token
  for update;
  if not found then
    return;
  end if;

  return query
  insert into public.telegram_news_request_checkpoints as checkpoints (
    update_id,
    status,
    draft_id,
    preview,
    window_hours,
    publication_message_id,
    settings_snapshot
  ) values (
    v_update_id,
    p_status,
    p_draft_id,
    p_preview,
    p_window_hours,
    p_publication_message_id,
    p_settings_snapshot
  )
  on conflict (update_id) do update
  set status = excluded.status,
      draft_id = excluded.draft_id,
      preview = excluded.preview,
      window_hours = excluded.window_hours,
      publication_message_id = excluded.publication_message_id,
      settings_snapshot = excluded.settings_snapshot,
      updated_at = now()
  returning checkpoints.*;
end;
$$;

revoke all on function public.save_telegram_news_job_checkpoint(uuid, uuid, text, uuid, text, integer, bigint, jsonb)
  from public, anon, authenticated;
grant execute on function public.save_telegram_news_job_checkpoint(uuid, uuid, text, uuid, text, integer, bigint, jsonb)
  to service_role;
