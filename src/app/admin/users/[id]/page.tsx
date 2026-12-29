import { notFound } from "next/navigation";
import Link from "next/link";
import AccountActions from "@/components/admin/AccountActions";
import PromoteToAdmin from "@/components/admin/PromoteToAdmin";
import AssignedStaff from "@/components/admin/AssignedStaff";
import { createClient } from "@/lib/supabase/server";
import { getDomainAccess, hasDomainAccess, hasFullDomainAccess } from "@/lib/domainAccess";
import AccessRestricted from "@/components/admin/AccessRestricted";

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <label className="text-sm text-gray-600">{label}</label>
      <input
        type="text"
        defaultValue={value}
        readOnly
        className="mt-1 w-full rounded-lg border border-gray-200 bg-white px-4 py-2.5 text-sm text-gray-700"
      />
    </div>
  );
}

export default async function AdminUserDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();

  const clientDataAccess = await getDomainAccess(supabase, "client_data");
  if (!hasDomainAccess(clientDataAccess)) {
    return <AccessRestricted />;
  }
  const canEditStatus = hasFullDomainAccess(clientDataAccess);
  const { data: canManageRoles } = await supabase.rpc("can_manage_roles");

  const { data: profile } = await supabase
    .from("profiles")
    .select("id, name, email, status, created_at, avatar_url, address, city, postal_code, country")
    .eq("id", id)
    .eq("role", "customer")
    .single();

  if (!profile) {
    notFound();
  }

  // A count, not the documents themselves: this screen is the customer
  // record. Their bills and letters belong to a case, and /admin/cases/[id]
  // already shows the real ones.
  const { count: billsCount } = await supabase
    .from("bills")
    .select("id", { count: "exact", head: true })
    .eq("user_id", id);

  const { count: casesCount } = await supabase
    .from("cases")
    .select("id", { count: "exact", head: true })
    .eq("user_id", id);

  const { data: canDelete } = await supabase.rpc("can_delete_accounts");
  const { data: roles } = await supabase.from("roles").select("id, name").order("name");

  // Roles that only reach assigned customers (Contractor today), the people
  // in them, and which of them have this customer.
  let assignable: { id: string; name: string }[] = [];
  let assignedIds: string[] = [];
  if (canManageRoles === true) {
    const { data: limitedRoles } = await supabase
      .from("role_domain_access")
      .select("role_id")
      .eq("domain", "client_data")
      .eq("access_level", "assigned_only");
    const [{ data: staff }, { data: assignments }] = await Promise.all([
      supabase
        .from("profiles")
        .select("id, name")
        .eq("role", "admin")
        .in("role_id", (limitedRoles ?? []).map((r) => r.role_id))
        .order("name"),
      supabase.from("staff_assignments").select("staff_id").eq("customer_id", id),
    ]);
    assignable = staff ?? [];
    assignedIds = (assignments ?? []).map((a) => a.staff_id);
  }

  // Figma shows a single Address line. The profile stores it in four
  // columns, so they are joined here rather than shown as four fields the
  // design doesn't have.
  const address = [profile.address, profile.city, profile.postal_code, profile.country]
    .filter((part) => part?.trim())
    .join(", ");

  return (
    <div>
      <Link href="/admin/users" className="mb-4 inline-block text-sm font-medium text-primary-600 hover:text-primary-700">
        ← Back to Customers
      </Link>
      <h1 className="mb-6 font-serif text-3xl font-bold text-gray-900">Customers</h1>

      <div className="flex flex-wrap items-center gap-6">
        {profile.avatar_url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={profile.avatar_url} alt="" className="h-20 w-20 shrink-0 rounded-full object-cover" />
        ) : (
          <span className="h-20 w-20 shrink-0 rounded-full bg-primary-100" />
        )}
        <div className="flex flex-wrap gap-6 text-sm text-gray-500 sm:gap-10">
          <div>
            <p>Date Joined:</p>
            <p className="mt-1 font-medium text-gray-800">
              {new Date(profile.created_at).toLocaleDateString("en-GB", {
                day: "2-digit",
                month: "2-digit",
                year: "2-digit",
              })}
            </p>
          </div>
          <div>
            <p>Bills Uploaded:</p>
            <p className="mt-1 font-medium text-gray-800">{String(billsCount ?? 0).padStart(2, "0")}</p>
          </div>
          <div>
            <p>Active Cases:</p>
            <p className="mt-1 font-medium text-gray-800">{String(casesCount ?? 0).padStart(2, "0")}</p>
          </div>
        </div>
      </div>

      {/* Figma 228:1795 lays this out as plain customer details and
          nothing else — no documents. A bill and its letters belong to a
          case, not to the person, and /admin/cases/[id] shows the real
          ones with the panel that can actually manage them. The two cards
          that used to sit here were permanent placeholders: they read
          "Not generated yet" whether or not a letter existed. */}
      <div className="mt-8 grid gap-5 sm:grid-cols-3">
        <Field label="Full name" value={profile.name} />
        <Field label="Email" value={profile.email} />
        <Field label="Address" value={address} />
        <Field label="Status" value={profile.status === "active" ? "Active" : "Suspended"} />
      </div>

      <div className="mt-8 flex flex-wrap items-start gap-4">
        <AccountActions
          userId={profile.id}
          initialStatus={profile.status}
          canDelete={Boolean(canDelete)}
          canWrite={canEditStatus}
        />
        {canManageRoles === true && <PromoteToAdmin userId={profile.id} roles={roles ?? []} />}
      </div>

      {assignable.length > 0 && (
        <AssignedStaff customerId={profile.id} staff={assignable} initialAssignedIds={assignedIds} />
      )}
    </div>
  );
}
