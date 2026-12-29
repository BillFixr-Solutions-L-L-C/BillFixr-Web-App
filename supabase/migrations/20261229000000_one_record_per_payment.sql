-- One payment_records row per Stripe payment.
--
-- create-intent checks for an existing row and then inserts one. Two
-- requests arriving together both find nothing, get the same PaymentIntent
-- back from Stripe, and both insert. The webhook looks the row up by
-- processor_ref expecting one, fails on two, and never marks the payment
-- paid or creates the case. Seen live 2026-12-18: two rows 4ms apart, four
-- more from the retries, and a $5 fee taken with no case to show for it.
--
-- No check in the route can close that gap; this can.

begin;

-- Keep the row that says the most: paid, then linked to a case, then the
-- first written. The rest are copies of the same charge. A copy with a
-- dispute on it makes this fail on the foreign key, which is intended:
-- that one needs a person.
delete from public.payment_records
 where id in (
   select id
     from (
       select id,
              row_number() over (
                partition by processor_ref
                order by (status = 'paid') desc, (case_id is not null) desc, created_at, id
              ) as copy
         from public.payment_records
        where processor_ref is not null
     ) ranked
    where copy > 1
 );

create unique index if not exists payment_records_processor_ref_key
  on public.payment_records (processor_ref)
  where processor_ref is not null;

commit;
