-- arXiv is not a news source for this channel: its papers were published as
-- news and are too technical for the audience. The rows stay, because
-- articles already published refer to them. To undo: set enabled = true.
update public.sources
set enabled = false,
    updated_at = now()
where enabled
  and (
    feed_url ~* '^https?://([a-z0-9-]+\.)*arxiv\.org([/:?#]|$)'
    or homepage_url ~* '^https?://([a-z0-9-]+\.)*arxiv\.org([/:?#]|$)'
  );
