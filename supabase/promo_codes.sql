-- Fitness Forge promo codes. Run once in Supabase -> SQL Editor.
-- Add, change or switch off codes in Table Editor -> promo_codes:
--   code         the word clients type (capitals; clients can type it in any case)
--   percent_off  0-100, e.g. 100 = free, 10 = 10% off
--   amount_off   dollars off, e.g. 20 (can be used with or instead of percent_off)
--   ends_on      optional last day the code works
--   active       untick to switch a code off
-- Only the send-plan function can read the table, so the list of codes stays private.

create table if not exists public.promo_codes (
  code         text primary key check (code = upper(code) and code <> ''),
  percent_off  numeric check (percent_off between 0 and 100),
  amount_off   numeric check (amount_off >= 0),
  ends_on      date,
  active       boolean not null default true,
  note         text,
  created_at   timestamptz not null default now()
);

alter table public.promo_codes enable row level security;
revoke all on public.promo_codes from anon, authenticated;
grant select on public.promo_codes to service_role;

alter table public.plan_requests add column if not exists promo_code text;

insert into public.promo_codes (code, percent_off, note)
values ('FORGEALEX', 100, 'Alex: all services free')
on conflict (code) do nothing;
