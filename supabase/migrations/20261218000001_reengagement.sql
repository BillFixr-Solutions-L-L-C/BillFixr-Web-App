-- Re-engagement email: what was sent, and who asked us to stop.
--
-- Asked for 2026-12-18: email people who registered and never used the
-- service, at about a month and again at about three.
--
-- This is the first mail BillFixr sends that is not transactional.
-- Everything until now went out because the customer did something -- they
-- registered, their provider replied, their case closed. A nudge to
-- someone who has done nothing is promotional, and promotional email to a
-- US consumer needs a working opt-out under CAN-SPAM. Hence the column.

alter table public.profiles
  add column if not exists reengagement_opted_out boolean not null default false;

comment on column public.profiles.reengagement_opted_out is
  'Set when the customer uses the unsubscribe link. Suppresses re-engagement mail only -- transactional mail about their own case is unaffected.';

-- One row per nudge actually sent, rather than a timestamp column per
-- stage. A stage is added by inserting a new name, with no migration and
-- no new column, and the send history stays readable after the fact.
create table if not exists public.reengagement_sends (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  -- 'month_1', 'month_3'. Text rather than an enum so a stage can be
  -- added without a migration.
  stage text not null,
  sent_at timestamptz not null default now(),
  -- The same stage must never go out twice, whatever the cron does on a
  -- retry or a double-trigger. Enforced here rather than in the query,
  -- because the query runs on a schedule and the database is the only
  -- thing that sees every attempt.
  unique (user_id, stage)
);

create index if not exists reengagement_sends_user_idx
  on public.reengagement_sends (user_id);

alter table public.reengagement_sends enable row level security;

-- Readable by the person it is about, and by an admin. Written only by
-- the cron, which holds the service role and bypasses RLS.
drop policy if exists "reengagement_sends_own_read" on public.reengagement_sends;
create policy "reengagement_sends_own_read" on public.reengagement_sends
  for select using (user_id = auth.uid() or public.is_admin());
