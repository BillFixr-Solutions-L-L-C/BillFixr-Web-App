-- A customer's case documents are read through the app, not from storage.
--
-- Staff upload the provider's documents into the customer's own folder,
-- <customer>/case-documents/<case>/<file>, and the rule below let a customer
-- read everything in it. The new bill is one of those files, and it is
-- locked until the fee is paid -- but only by the app. Signed in, a customer
-- could ask storage for it directly and skip the payment.
--
-- /api/dashboard/case-documents/[id] serves these files with the service
-- role after checking the payment, so customers lose nothing. Their own
-- uploads sit directly in their folder and are unaffected, as is staff access.
--
-- Apply AFTER the matching web release: before it, the completed case page
-- signed these files as the customer.

begin;

drop policy if exists "bills_storage_select_own_or_admin" on storage.objects;
create policy "bills_storage_select_own_or_admin" on storage.objects
  for select using (
    bucket_id = 'bills'
    and (
      (
        auth.uid()::text = (storage.foldername(name))[1]
        and (storage.foldername(name))[2] is distinct from 'case-documents'
      )
      or (select public.reads_all_customers())
      or (storage.foldername(name))[1] in (select c::text from public.assigned_customers() c)
    )
  );

commit;
