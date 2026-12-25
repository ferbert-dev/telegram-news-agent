-- Saving AI usage is "insert ... on conflict (provider, provider_response_id)
-- do update set provider_response_id = excluded.provider_response_id", which
-- needs the update right on that one column. service_role could only read and
-- insert. The other columns stay unchangeable for it.
-- To undo: revoke update (provider_response_id) on table
-- public.ai_usage_events from service_role.
grant update (provider_response_id)
  on table public.ai_usage_events
  to service_role;
