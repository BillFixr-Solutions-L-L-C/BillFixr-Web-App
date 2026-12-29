-- What a staff member can read follows their role.
--
-- An end-to-end run on 2026-12-29 signed in as each of the nine roles.
-- The pages were gated, but the select policies underneath mostly asked
-- only is_admin(), so any staff session could read every customer, bill,
-- case and payment straight from the API -- HR included. The same run
-- found that System Admin could make itself Super Admin, that a suspended
-- admin's session still passed every policy, and that 'assigned_only'
-- meant "everything" because there was nothing to assign.
--
-- Safe to run twice.

-- 1. Who is asking ---------------------------------------------------------
-- Every permission below goes through this, so suspending or demoting
-- someone removes all of them at once.
create or replace function public.staff_role_id()
returns uuid language sql security definer set search_path = public stable as $$
  select role_id from public.profiles
  where id = auth.uid() and role = 'admin' and status = 'active';
$$;

create or replace function public.is_admin()
returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin' and status = 'active'
  );
$$;

create or replace function public.get_domain_access(p_domain text)
returns text language sql security definer set search_path = public stable as $$
  select coalesce(
    (select access_level from public.role_domain_access
     where role_id = public.staff_role_id() and domain = p_domain),
    'none'
  );
$$;

create or replace function public.can_delete_accounts()
returns boolean language sql security definer set search_path = public stable as $$
  select coalesce((select can_delete_accounts from public.roles where id = public.staff_role_id()), false);
$$;
create or replace function public.can_delete_bills()
returns boolean language sql security definer set search_path = public stable as $$
  select coalesce((select can_delete_bills from public.roles where id = public.staff_role_id()), false);
$$;
create or replace function public.can_issue_refunds()
returns boolean language sql security definer set search_path = public stable as $$
  select coalesce((select can_issue_refunds from public.roles where id = public.staff_role_id()), false);
$$;
create or replace function public.can_email_customers()
returns boolean language sql security definer set search_path = public stable as $$
  select coalesce((select can_email_customers from public.roles where id = public.staff_role_id()), false);
$$;

-- Handing out roles is handing out every permission there is, so it is its
-- own permission and not part of 'system'.
alter table public.roles add column if not exists can_manage_roles boolean not null default false;
update public.roles set can_manage_roles = true where name = 'Super Admin';

create or replace function public.can_manage_roles()
returns boolean language sql security definer set search_path = public stable as $$
  select coalesce((select can_manage_roles from public.roles where id = public.staff_role_id()), false);
$$;

-- 2. Which customers -------------------------------------------------------
create table if not exists public.staff_assignments (
  staff_id uuid not null references public.profiles (id) on delete cascade,
  customer_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (staff_id, customer_id)
);
create index if not exists staff_assignments_customer_idx on public.staff_assignments (customer_id);
alter table public.staff_assignments enable row level security;

drop policy if exists "staff_assignments_select" on public.staff_assignments;
create policy "staff_assignments_select" on public.staff_assignments
  for select using ((staff_id = auth.uid() and public.is_admin()) or public.can_manage_roles());
drop policy if exists "staff_assignments_write" on public.staff_assignments;
create policy "staff_assignments_write" on public.staff_assignments
  for all using (public.can_manage_roles()) with check (public.can_manage_roles());

create or replace function public.reads_all_customers()
returns boolean language sql security definer set search_path = public stable as $$
  select public.get_domain_access('client_data') not in ('none', 'assigned_only');
$$;

create or replace function public.assigned_customers()
returns setof uuid language sql security definer set search_path = public stable as $$
  select customer_id from public.staff_assignments
  where staff_id = auth.uid() and public.get_domain_access('client_data') = 'assigned_only';
$$;

-- 3. Client data -----------------------------------------------------------
-- The function calls sit in sub-selects so Postgres runs each once per
-- query rather than once per row.
drop policy if exists "bills_select_own_or_admin" on public.bills;
create policy "bills_select_own_or_admin" on public.bills
  for select using (
    user_id = auth.uid()
    or (select public.reads_all_customers())
    or user_id in (select public.assigned_customers())
  );

drop policy if exists "cases_select_own_or_admin" on public.cases;
create policy "cases_select_own_or_admin" on public.cases
  for select using (
    user_id = auth.uid()
    or (select public.reads_all_customers())
    or user_id in (select public.assigned_customers())
  );

drop policy if exists "case_documents_select_own_or_admin" on public.case_documents;
create policy "case_documents_select_own_or_admin" on public.case_documents
  for select using (
    user_id = auth.uid()
    or (select public.reads_all_customers())
    or user_id in (select public.assigned_customers())
  );

drop policy if exists "hipaa_authorizations_select_own_or_admin" on public.hipaa_authorizations;
create policy "hipaa_authorizations_select_own_or_admin" on public.hipaa_authorizations
  for select using (
    user_id = auth.uid()
    or (select public.reads_all_customers())
    or user_id in (select public.assigned_customers())
  );

drop policy if exists "support_tickets_select_own_or_admin" on public.support_tickets;
create policy "support_tickets_select_own_or_admin" on public.support_tickets
  for select using (
    user_id = auth.uid()
    or (select public.reads_all_customers())
    or user_id in (select public.assigned_customers())
  );

drop policy if exists "testimonials_select_approved_or_own_or_admin" on public.testimonials;
create policy "testimonials_select_approved_or_own_or_admin" on public.testimonials
  for select using (
    status = 'approved'
    or user_id = auth.uid()
    or (select public.reads_all_customers())
    or user_id in (select public.assigned_customers())
  );

drop policy if exists "reengagement_sends_own_read" on public.reengagement_sends;
create policy "reengagement_sends_own_read" on public.reengagement_sends
  for select using (
    user_id = auth.uid()
    or (select public.reads_all_customers())
    or user_id in (select public.assigned_customers())
  );

-- These hang off a case or a ticket and are readable by whoever can read
-- that. The parent's own policy applies inside the sub-select.
drop policy if exists "letter_events_select_own_or_admin" on public.letter_events;
create policy "letter_events_select_own_or_admin" on public.letter_events
  for select using (exists (select 1 from public.cases c where c.id = letter_events.case_id));

drop policy if exists "communication_logs_select_own_or_admin" on public.communication_logs;
create policy "communication_logs_select_own_or_admin" on public.communication_logs
  for select using (exists (select 1 from public.cases c where c.id = communication_logs.case_id));

-- Staff only, as before: customers have never been shown the schedule.
drop policy if exists "follow_ups_select_admin" on public.follow_ups;
create policy "follow_ups_select_admin" on public.follow_ups
  for select using (
    (select public.is_admin())
    and exists (select 1 from public.cases c where c.id = follow_ups.case_id)
  );

drop policy if exists "chat_messages_select_own_or_admin" on public.chat_messages;
create policy "chat_messages_select_own_or_admin" on public.chat_messages
  for select using (exists (select 1 from public.support_tickets t where t.id = chat_messages.ticket_id));

drop policy if exists "newsletter_subscribers_select_admin" on public.newsletter_subscribers;
create policy "newsletter_subscribers_select_admin" on public.newsletter_subscribers
  for select using ((select public.reads_all_customers()));

-- 4. Finance, HR and system ------------------------------------------------
drop policy if exists "payment_records_select_own_or_admin" on public.payment_records;
create policy "payment_records_select_own_or_admin" on public.payment_records
  for select using (user_id = auth.uid() or (select public.get_domain_access('finance')) <> 'none');

drop policy if exists "payment_disputes_select_admin" on public.payment_disputes;
create policy "payment_disputes_select_admin" on public.payment_disputes
  for select using ((select public.get_domain_access('finance')) <> 'none');

drop policy if exists "job_applications_select_admin" on public.job_applications;
create policy "job_applications_select_admin" on public.job_applications
  for select using ((select public.get_domain_access('hr')) <> 'none');

drop policy if exists "job_postings_select_public" on public.job_postings;
create policy "job_postings_select_public" on public.job_postings
  for select using (status = 'open' or (select public.get_domain_access('hr')) <> 'none');

drop policy if exists "admin_activity_log_select_admin" on public.admin_activity_log;
create policy "admin_activity_log_select_admin" on public.admin_activity_log
  for select using ((select public.get_domain_access('system')) <> 'none');

-- An entry can only be written in your own name.
drop policy if exists "admin_activity_log_insert_admin" on public.admin_activity_log;
create policy "admin_activity_log_insert_admin" on public.admin_activity_log
  for insert with check (public.is_admin() and actor_id = auth.uid());

drop policy if exists "signup_attempts_admin_read" on public.signup_attempts;
create policy "signup_attempts_admin_read" on public.signup_attempts
  for select using ((select public.get_domain_access('system')) <> 'none');

drop policy if exists "blocked_email_domains_admin_write" on public.blocked_email_domains;
create policy "blocked_email_domains_admin_write" on public.blocked_email_domains
  for all using (public.get_domain_access('system') = 'full')
  with check (public.get_domain_access('system') = 'full');

-- Every screen that reads notifications asks for its own user's.
drop policy if exists "notifications_select_own_or_admin" on public.notifications;
create policy "notifications_select_own_or_admin" on public.notifications
  for select using (user_id = auth.uid());

drop policy if exists "notifications_update_own_read_state" on public.notifications;
create policy "notifications_update_own_read_state" on public.notifications
  for update using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and type = (select n.type from public.notifications n where n.id = notifications.id)
    and message = (select n.message from public.notifications n where n.id = notifications.id)
  );

-- 5. Profiles --------------------------------------------------------------
drop policy if exists "profiles_select_own_or_admin" on public.profiles;
create policy "profiles_select_own_or_admin" on public.profiles
  for select using (
    id = auth.uid()
    or (
      role = 'customer'
      and ((select public.reads_all_customers()) or id in (select public.assigned_customers()))
    )
    or (role = 'admin' and (select public.get_domain_access('system')) <> 'none')
  );

-- The row as it stands, compared with the row being written. Functions
-- rather than sub-selects on profiles: the read policy above contains
-- sub-selects of its own, and Postgres then rejects a policy on profiles
-- that queries profiles as infinite recursion -- on every update.
create or replace function public.profile_role_unchanged(p_id uuid, p_role text, p_role_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.profiles
    where id = p_id
      and (id = auth.uid() or public.is_admin())
      and role = p_role
      and role_id is not distinct from p_role_id
  );
$$;

create or replace function public.own_standing_unchanged(p_status text, p_exempt boolean, p_email text)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid()
      and status = p_status
      and profile_completion_exempt = p_exempt
      and email = p_email
  );
$$;

drop policy if exists "profiles_update_own_or_admin" on public.profiles;
create policy "profiles_update_own_or_admin" on public.profiles
  for update using (id = auth.uid() or public.is_admin())
  with check (
    public.can_manage_roles()
    or (
      public.profile_role_unchanged(id, role, role_id)
      and case
        -- Your own row, customer or staff: anything but what you are
        -- allowed to do.
        when id = auth.uid() then
          public.own_standing_unchanged(status, profile_completion_exempt, email)
        when role = 'admin' then public.get_domain_access('system') = 'full'
        when role = 'customer' then public.get_domain_access('client_data') = 'full'
        else false
      end
    )
  );

-- Same recursion, same answer: a customer rating a finished chat may not
-- rewrite the ticket. The rule itself is unchanged.
create or replace function public.own_ticket_text_unchanged(p_id uuid, p_subject text, p_message text)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.support_tickets
    where id = p_id and user_id = auth.uid() and subject = p_subject and message = p_message
  );
$$;

drop policy if exists "support_tickets_update_own_rating" on public.support_tickets;
create policy "support_tickets_update_own_rating" on public.support_tickets
  for update using (user_id = auth.uid() and status = 'resolved')
  with check (
    user_id = auth.uid()
    and status = 'resolved'
    and public.own_ticket_text_unchanged(id, subject, message)
    and chat_rating between 1 and 5
  );

-- 6. The permission table itself ------------------------------------------
drop policy if exists "roles_insert_admin" on public.roles;
create policy "roles_insert_admin" on public.roles for insert with check (public.can_manage_roles());
drop policy if exists "roles_update_admin" on public.roles;
create policy "roles_update_admin" on public.roles
  for update using (public.can_manage_roles()) with check (public.can_manage_roles());
drop policy if exists "roles_delete_admin" on public.roles;
create policy "roles_delete_admin" on public.roles for delete using (public.can_manage_roles());

drop policy if exists "role_domain_access_insert_admin" on public.role_domain_access;
create policy "role_domain_access_insert_admin" on public.role_domain_access
  for insert with check (public.can_manage_roles());
drop policy if exists "role_domain_access_update_admin" on public.role_domain_access;
create policy "role_domain_access_update_admin" on public.role_domain_access
  for update using (public.can_manage_roles()) with check (public.can_manage_roles());
drop policy if exists "role_domain_access_delete_admin" on public.role_domain_access;
create policy "role_domain_access_delete_admin" on public.role_domain_access
  for delete using (public.can_manage_roles());

-- 7. Files -----------------------------------------------------------------
-- The first folder is the customer's id, for uploads and case documents.
drop policy if exists "bills_storage_select_own_or_admin" on storage.objects;
create policy "bills_storage_select_own_or_admin" on storage.objects
  for select using (
    bucket_id = 'bills'
    and (
      auth.uid()::text = (storage.foldername(name))[1]
      or (select public.reads_all_customers())
      or (storage.foldername(name))[1] in (select c::text from public.assigned_customers() c)
    )
  );

drop policy if exists "avatars_storage_select_own_or_admin" on storage.objects;
create policy "avatars_storage_select_own_or_admin" on storage.objects
  for select using (
    bucket_id = 'avatars'
    and (
      auth.uid()::text = (storage.foldername(name))[1]
      or (select public.reads_all_customers())
      or (storage.foldername(name))[1] in (select c::text from public.assigned_customers() c)
    )
  );

-- 8. A ticket's subject is the customer's words; it went to every admin's
-- bell. Same audience as a live chat message.
create or replace function public.notify_admins_new_support_ticket()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.notifications (user_id, type, message)
  select p.id, 'support_ticket', 'New support ticket: ' || new.subject
  from public.profiles p
  join public.role_domain_access rda on rda.role_id = p.role_id
  where p.role = 'admin' and p.status = 'active'
    and rda.domain = 'client_data' and rda.access_level = 'full';
  return new;
end;
$$;
