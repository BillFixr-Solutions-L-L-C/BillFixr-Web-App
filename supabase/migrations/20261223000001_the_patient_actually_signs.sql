-- The patient's written authorisation to act as their representative.
--
-- Every dispute letter this product sends is signed "Authorized
-- Representative on behalf of: <patient>". Nothing stood behind that.
-- The engine could render a HIPAA form, but it was an unexecuted
-- template that printed "Signed: <name> (Electronically signed &
-- verified)" above a literal "Date: Current Date", so it was correctly
-- never attached to anything, and a provider who asked for the
-- authorisation was told only that we were obtaining it.
--
-- This is where it is obtained. One row per bill, written by the
-- service role after the route has composed the text itself from the
-- bill and the profile -- the customer's browser sends their typed
-- name, their date of birth and their agreement, never the text they
-- are agreeing to.

create table if not exists public.hipaa_authorizations (
  id uuid primary key default gen_random_uuid(),
  bill_id uuid not null references public.bills (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,

  -- As typed by the patient. This is the signature, so it is stored as
  -- given rather than normalised against the profile name.
  patient_name text not null,
  patient_dob date not null,

  -- What the form named, snapshotted. A provider later renamed on the
  -- bill must not retroactively change the document somebody signed.
  provider_name text not null,
  account_number text not null,

  -- The exact text agreed to. The whole value of an authorisation is
  -- being able to show what was authorised, so it is kept verbatim and
  -- never regenerated for display.
  authorization_text text not null,

  signed_at timestamptz not null default now(),
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

-- One live authorisation per bill. Revoking leaves the row in place --
-- a revoked authorisation is evidence of what was authorised while it
-- stood, so it is never deleted -- and lets a new one be signed.
create unique index if not exists hipaa_authorizations_one_live_per_bill
  on public.hipaa_authorizations (bill_id)
  where revoked_at is null;

create index if not exists hipaa_authorizations_user_idx
  on public.hipaa_authorizations (user_id, signed_at desc);

alter table public.hipaa_authorizations enable row level security;

-- The patient can read their own authorisation; staff with client data
-- access can read any, because a provider who challenges one will ask
-- support, not the patient. Nobody writes through this policy: the
-- route composes the text and writes with the service role, so a
-- browser cannot store a document of its own wording and call it
-- signed.
drop policy if exists "hipaa_authorizations_select_own_or_admin" on public.hipaa_authorizations;
create policy "hipaa_authorizations_select_own_or_admin" on public.hipaa_authorizations
  for select using (user_id = auth.uid() or public.is_admin());

comment on table public.hipaa_authorizations is
  'Patient authorisations under 45 CFR 164.508 appointing BillFixr as representative for one bill. The signed text is stored verbatim; revoked rows are kept as the record of what was authorised while the authorisation stood.';
