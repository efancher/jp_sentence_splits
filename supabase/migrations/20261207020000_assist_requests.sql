-- Deferred assistant queue (docs/DEFERRED_ASSIST_QUEUE.md): a cloud-only work queue so a device that cannot reach
-- the box (no Tailscale) can still ask for assistant work. The box polls with the service role key, runs each row
-- through its own /assist and stores the raw reply; the client validates and applies it. NOT part of the sync
-- protocol: no version column, no sync_events trigger, hard-deleted once applied or expired.
create table public.assist_requests (
  id text primary key,
  owner_id uuid not null references auth.users (id) on delete cascade default auth.uid(),
  kind text not null check (kind in ('production_prep', 'production_judge')),
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed', 'cancelled')),
  reply jsonb,
  error text,
  attempts integer not null default 0,
  claimed_at timestamptz,
  dedupe_key text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 days'
);

-- One live request per (owner, dedupe_key); a failed or cancelled row may be asked for again.
create unique index assist_requests_open_dedupe_idx
  on public.assist_requests (owner_id, dedupe_key) where status in ('pending', 'running', 'done');
create index assist_requests_owner_idx on public.assist_requests (owner_id, status);
create index assist_requests_pending_idx on public.assist_requests (created_at) where status = 'pending';

alter table public.assist_requests enable row level security;

-- The client may queue, read and discard its own rows. Only the box (service role, bypasses RLS) changes
-- status/reply, so a client cannot forge a "done" reply for another device to apply.
create policy assist_requests_select on public.assist_requests
  for select to authenticated using (owner_id = auth.uid());
create policy assist_requests_insert on public.assist_requests
  for insert to authenticated
  with check (owner_id = auth.uid() and status = 'pending' and reply is null and attempts = 0);
create policy assist_requests_delete on public.assist_requests
  for delete to authenticated using (owner_id = auth.uid());

-- Atomic claim for the box worker: take up to `max_rows` pending rows (and rows whose claim went stale) so two
-- overlapping runs can never take the same row. Callable only with the service role.
create or replace function public.claim_assist_requests(max_rows integer, stale_after interval)
returns setof public.assist_requests
language sql
security invoker
as $$
  update public.assist_requests r
     set status = 'running', claimed_at = now(), attempts = r.attempts + 1, updated_at = now()
   where r.id in (
     select id from public.assist_requests
      where expires_at > now()
        and attempts < 3
        and (status = 'pending' or (status = 'running' and claimed_at < now() - stale_after))
      order by created_at
      limit max_rows
      for update skip locked)
  returning r.*;
$$;
revoke all on function public.claim_assist_requests(integer, interval) from public, anon, authenticated;
grant execute on function public.claim_assist_requests(integer, interval) to service_role;
