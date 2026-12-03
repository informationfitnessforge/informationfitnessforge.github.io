-- Fitness Forge: the list of plans sent from the website.
-- Run once in Supabase -> SQL Editor. Only the send-plan function (which uses the
-- service role) can read or write it: Row Level Security is on and there are no
-- policies, so the public API keys see nothing.

create table if not exists public.plan_requests (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  name        text not null,
  email       text not null,
  goal        text,
  first_time  boolean not null default false,
  plan        text,
  about       text,
  ip_hash     text,           -- a one-way hash of the sender's IP, only for the "too many" limit
  forms_sent  boolean not null default false
);

alter table public.plan_requests enable row level security;
revoke all on public.plan_requests from anon, authenticated;
-- The project doesn't grant new tables to the API automatically, so let the function in.
grant select, insert on public.plan_requests to service_role;
grant usage, select on all sequences in schema public to service_role;

create index if not exists plan_requests_ip_time on public.plan_requests (ip_hash, created_at);
create index if not exists plan_requests_email_time on public.plan_requests (email, created_at);
