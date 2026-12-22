-- A notification per provider reply, not per case.
--
-- `provider_replied` was announced from inside the conditional update that
-- moves a case `awaiting_response` -> `response_received`. That update is
-- deliberately once-per-case: it is what stops two concurrent polls both
-- announcing the same thing. But it also means the SECOND reply from a
-- provider, and the third, announced nothing at all -- the case was
-- already at `response_received`, the update matched no row, and the
-- function returned before it reached the notification.
--
-- Reported 2026-12-21: "Notification is not coming in for every response
-- coming from the provider, Notification only came once, for the first
-- response from provider."
--
-- Polls repeating is not the same question as replies repeating, so the
-- answer is a high-water mark over the replies themselves rather than the
-- status transition.
alter table public.cases
  add column last_provider_reply_at timestamptz;

-- Backfilled to now() rather than left null.
--
-- Null would read as "nothing has ever been announced on this case", so
-- the next sync would re-announce a reply the customer was already told
-- about -- on every case that has ever had one, all at once. Every reply
-- that arrives after this migration is still newer than now() and still
-- announced.
update public.cases
   set last_provider_reply_at = now()
 where negotiation_id is not null;

comment on column public.cases.last_provider_reply_at is
  'The timestamp of the newest provider reply the customer and the team have already been notified about. Compared against the newest INBOUND message on the negotiation in src/lib/caseStatusSync.ts; a newer one means a notification is owed. Not a record of when replies arrived -- that is the negotiation''s own message history.';
