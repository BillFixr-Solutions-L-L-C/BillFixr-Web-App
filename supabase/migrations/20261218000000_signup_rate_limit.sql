-- Per-IP rate limiting for registration, and the record it needs.
--
-- Why this exists: registration used to go through
-- supabase.auth.signUp() from the browser, which Supabase rate-limits
-- itself. Moving it to /api/auth/register (so the confirmation email
-- could be sent in the customer's own language) put the service role
-- behind the door, and the platform limit no longer applies to a caller
-- holding that key. The route has said so in a comment since the day it
-- was written; this is the limit it asked for.
--
-- The bill for not having it, measured 2026-12-18: 600 registrations, 555
-- of which never confirmed the address and never signed in. Every one of
-- those sent a confirmation email from billfixr.com to an address that
-- may not exist -- which spends the sending reputation of the domain the
-- hospital letters go out on.
--
-- Why a table rather than memory: this runs on Vercel's serverless
-- functions. Each invocation may be a fresh instance, so an in-process
-- counter limits one lambda rather than one IP, which is no limit at all.

create table if not exists public.signup_attempts (
  id uuid primary key default gen_random_uuid(),
  -- An HMAC of the address, never the address itself. The point is to
  -- recognise a repeat caller, which a keyed digest does just as well as
  -- the IP, and a plain SHA-256 would not be enough on its own: the whole
  -- IPv4 space is four billion values, so an unkeyed hash of one is
  -- reversible by anyone who takes an afternoon over it.
  ip_hash text not null,
  -- Whether the attempt was allowed through. Kept so the rate of refusals
  -- is visible without having to infer it from the absence of accounts.
  outcome text not null default 'allowed',
  created_at timestamptz not null default now()
);

-- The only query this table serves: how many attempts from this caller
-- since a cutoff. Ordered so the window scan stops early.
create index if not exists signup_attempts_ip_created_idx
  on public.signup_attempts (ip_hash, created_at desc);

-- For the sweep that trims old rows.
create index if not exists signup_attempts_created_idx
  on public.signup_attempts (created_at);

alter table public.signup_attempts enable row level security;

-- No policy for anyone but an admin reading it. The route writes with the
-- service role, which bypasses RLS; nothing client-side has any business
-- reading the attempt log, and an unauthenticated visitor must not be
-- able to tell whether an address or an address range has tried before.
drop policy if exists "signup_attempts_admin_read" on public.signup_attempts;
create policy "signup_attempts_admin_read" on public.signup_attempts
  for select using (public.is_admin());

comment on table public.signup_attempts is
  'Per-IP registration attempts, keyed by HMAC. Written by /api/auth/register; trimmed by the daily cron.';
