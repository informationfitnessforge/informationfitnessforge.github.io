-- Fitness Forge app: accounts, workouts and weigh-ins.
-- Run once in Supabase -> SQL Editor. Safe to run again.
--
-- Who sees what (enforced by the database, not just the page):
--   client: only their own profile, workouts and weigh-ins
--   coach (Adam) and admin: every client, and can leave notes
-- Accounts are made by invitation only (Supabase -> Authentication -> Users -> Invite).
-- Everyone starts as a client; make someone a coach or admin with:
--   update public.profiles set role = 'admin' where email = 'someone@example.com';

-- ---------- Tables ----------

create table if not exists public.plans (
  id         text primary key,
  name       text not null,
  exercises  jsonb not null   -- [{id, name, sets, reps, kind: weight|body|time, note}]
);

create table if not exists public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  email       text not null,
  name        text not null default '',
  role        text not null default 'client' check (role in ('client', 'coach', 'admin')),
  unit        text not null default 'lb' check (unit in ('lb', 'kg')),
  plan_id     text references public.plans (id) default 'full-body-a',
  created_at  timestamptz not null default now()
);

-- When the client was last emailed about a note (only the send-plan function sets it).
alter table public.profiles add column if not exists note_email_at timestamptz;

create table if not exists public.workouts (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles (id) on delete cascade default auth.uid(),
  done_at     timestamptz not null default now(),
  plan_name   text not null default '',
  exercises   jsonb not null,  -- [{id, name, kind, sets: [{lb, reps}]}]; weights are kept in lb
  coach_note  text,
  note_at     timestamptz,
  seen        boolean not null default false
);
create index if not exists workouts_user_time on public.workouts (user_id, done_at desc);

create table if not exists public.weigh_ins (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles (id) on delete cascade default auth.uid(),
  measured_on  date not null,
  lb           numeric(5, 1) not null check (lb > 0 and lb < 1000),
  coach_note   text,
  note_at      timestamptz,
  seen         boolean not null default false,
  unique (user_id, measured_on)
);

-- ---------- The starting workout ----------

insert into public.plans (id, name, exercises) values ('full-body-a', 'Full Body A', '[
  {"id": "squat",  "name": "Goblet Squat",         "sets": 3, "reps": 10, "kind": "weight", "note": "Chest up, sit between your heels."},
  {"id": "pushup", "name": "Push-up",              "sets": 3, "reps": 10, "kind": "body",   "note": "From the knees is fine to start."},
  {"id": "row",    "name": "One-Arm Dumbbell Row", "sets": 3, "reps": 10, "kind": "weight", "note": "10 each side."},
  {"id": "rdl",    "name": "Romanian Deadlift",    "sets": 3, "reps": 10, "kind": "weight", "note": "Soft knees, flat back."},
  {"id": "press",  "name": "Overhead Press",       "sets": 3, "reps": 8,  "kind": "weight", "note": ""},
  {"id": "plank",  "name": "Plank",                "sets": 3, "reps": 30, "kind": "time",   "note": "Hold for 30 seconds."}
]') on conflict (id) do nothing;

-- ---------- Helpers ----------

-- Is the signed-in person Adam or an admin?
create or replace function public.is_staff() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and role in ('coach', 'admin'));
$$;

-- Every new account gets a profile, as a client.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into profiles (id, email, name)
  values (new.id, new.email, coalesce(new.raw_user_meta_data ->> 'name', ''))
  on conflict (id) do nothing;
  return new;
end;
$$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Adam's note on a workout or weigh-in (kind: 'workout' or 'weigh_in'). An empty note removes it.
create or replace function public.set_note(kind text, entry uuid, note text) returns void
language plpgsql security definer set search_path = public as $$
declare clean text := nullif(btrim(note), '');
begin
  if not is_staff() then raise exception 'Only the Forgemaster can leave notes'; end if;
  if kind = 'workout' then
    update workouts set coach_note = clean, note_at = now(), seen = true where id = entry;
  elsif kind = 'weigh_in' then
    update weigh_ins set coach_note = clean, note_at = now(), seen = true where id = entry;
  else
    raise exception 'Unknown kind %', kind;
  end if;
end;
$$;

-- Adam has looked at a client: their new entries are no longer marked new.
create or replace function public.mark_seen(client uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_staff() then raise exception 'Only the Forgemaster can do this'; end if;
  update workouts set seen = true where user_id = client and not seen;
  update weigh_ins set seen = true where user_id = client and not seen;
end;
$$;

revoke all on function public.is_staff(), public.set_note(text, uuid, text), public.mark_seen(uuid), public.handle_new_user() from public, anon;
grant execute on function public.is_staff(), public.set_note(text, uuid, text), public.mark_seen(uuid) to authenticated;

-- ---------- Privacy rules ----------

alter table public.plans enable row level security;
alter table public.profiles enable row level security;
alter table public.workouts enable row level security;
alter table public.weigh_ins enable row level security;

drop policy if exists "signed in can read plans" on public.plans;
create policy "signed in can read plans" on public.plans for select to authenticated using (true);

drop policy if exists "own profile or staff" on public.profiles;
create policy "own profile or staff" on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_staff());
drop policy if exists "update own profile" on public.profiles;
create policy "update own profile" on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists "own workouts or staff" on public.workouts;
create policy "own workouts or staff" on public.workouts for select to authenticated
  using (user_id = auth.uid() or public.is_staff());
drop policy if exists "add own workouts" on public.workouts;
create policy "add own workouts" on public.workouts for insert to authenticated
  with check (user_id = auth.uid());
drop policy if exists "delete own workouts" on public.workouts;
create policy "delete own workouts" on public.workouts for delete to authenticated
  using (user_id = auth.uid());

drop policy if exists "own weigh-ins or staff" on public.weigh_ins;
create policy "own weigh-ins or staff" on public.weigh_ins for select to authenticated
  using (user_id = auth.uid() or public.is_staff());
drop policy if exists "add own weigh-ins" on public.weigh_ins;
create policy "add own weigh-ins" on public.weigh_ins for insert to authenticated
  with check (user_id = auth.uid());
drop policy if exists "change own weigh-ins" on public.weigh_ins;
create policy "change own weigh-ins" on public.weigh_ins for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "delete own weigh-ins" on public.weigh_ins;
create policy "delete own weigh-ins" on public.weigh_ins for delete to authenticated
  using (user_id = auth.uid());

-- The project doesn't grant new tables to the API automatically. Column lists keep people
-- from changing their own role, or writing a coach note on their own entries.
revoke all on public.plans, public.profiles, public.workouts, public.weigh_ins from anon, authenticated;
grant select on public.plans to authenticated;
grant select on public.profiles to authenticated;
grant update (name, unit) on public.profiles to authenticated;
grant select, delete on public.workouts to authenticated;
grant insert (user_id, done_at, plan_name, exercises) on public.workouts to authenticated;
grant select, delete on public.weigh_ins to authenticated;
grant insert (user_id, measured_on, lb) on public.weigh_ins to authenticated;
grant update (lb) on public.weigh_ins to authenticated;
grant all on public.plans, public.profiles, public.workouts, public.weigh_ins to service_role;
