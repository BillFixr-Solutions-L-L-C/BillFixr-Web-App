-- Why a case was closed, as a recorded fact rather than an inference.
--
-- Reported 2026-12-21: "Reason of closing this case to move it to
-- complete can't be only one, there are other reasons why the admin may
-- need to close a case."
--
-- Until now there were exactly two endings an admin could write, and each
-- was only offered in one situation: non-response (which refuses unless
-- the provider stayed silent AND the follow-ups are spent) and provider
-- disputed (which refuses unless the provider spoke). A case the client
-- asked us to drop, a duplicate, a bill they settled themselves, one the
-- insurer reprocessed -- none of those could be closed at all.
--
-- The reason also could not be read back afterwards. It was encoded in
-- the status: `closed` meant non-response and `closed_no_errors` meant
-- disputed. That stops working the moment there is more than one reason
-- per status, which is what this adds.
alter table public.cases
  add column closed_reason text,
  add column closed_note text,
  add column closed_at timestamptz;

-- The two endings that already existed are derivable, so they are
-- written rather than left null -- a half-populated column would make
-- every later count of "why do cases close" quietly wrong.
update public.cases
   set closed_reason = 'provider_no_response',
       closed_at = coalesce(closed_at, updated_at)
 where status = 'closed' and closed_reason is null;

update public.cases
   set closed_reason = 'provider_disputed',
       closed_at = coalesce(closed_at, updated_at)
 where status = 'closed_no_errors' and closed_reason is null;

comment on column public.cases.closed_reason is
  'Why the case was closed. One of the slugs in src/lib/caseCloseReasons.ts. Null on a case that is still open. Not derivable from `status` any more: several reasons map onto `closed`.';
comment on column public.cases.closed_note is
  'What the admin typed when closing. Required for the `other` reason, optional otherwise. Internal -- it is not shown to the customer, who gets the reason''s own wording.';
comment on column public.cases.closed_at is
  'When the case was closed. Backfilled from updated_at for cases closed before this column existed, so it is approximate for those.';
