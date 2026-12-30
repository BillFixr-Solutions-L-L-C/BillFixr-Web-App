import CaseTable from "@/components/admin/CaseTable";
import RevenueChart from "@/components/admin/RevenueChart";
import DonutChart from "@/components/admin/DonutChart";
import OpsPanel from "@/components/admin/OpsPanel";
import { WalletIcon, UploadsIcon, SupportIcon } from "@/components/admin/icons";
import { createClient } from "@/lib/supabase/server";
import { COMPLETED_STATUSES, PENDING_REVIEW_STATUSES } from "@/lib/caseStatus";
import { getDomainAccess, hasDomainAccess } from "@/lib/domainAccess";
import { bucketRevenueByMonth, caseStatusSegments } from "@/lib/adminAnalytics";
import { amountKept } from "@/lib/refundedPayment";

const REVENUE_MONTHS = 7;

export default async function AdminDashboardPage() {
  const supabase = await createClient();

  // A role that cannot read cases or payments gets no rows back, and a
  // count of no rows is 0. Leave those figures out rather than print them.
  const [seesCustomers, seesFinance] = (
    await Promise.all([getDomainAccess(supabase, "client_data"), getDomainAccess(supabase, "finance")])
  ).map(hasDomainAccess);

  if (!seesCustomers && !seesFinance) {
    return (
      <div className="rounded-2xl bg-white p-8 shadow-sm">
        <h1 className="font-serif text-2xl font-bold text-gray-900">Welcome</h1>
        <p className="mt-2 text-sm text-gray-500">
          Your role doesn&apos;t include customer or payment figures. Use the menu to open your sections.
        </p>
      </div>
    );
  }

  const revenueWindowStart = new Date();
  revenueWindowStart.setMonth(revenueWindowStart.getMonth() - (REVENUE_MONTHS - 1), 1);

  const [
    { count: totalCases },
    { count: completedCases },
    { count: pendingReviewCases },
    { count: uploadCount },
    { count: supportTicketCount },
    { data: paidPayments },
    { count: activeAccounts },
    { count: pendingPayments },
    { data: revenueHistory },
  ] = await Promise.all([
    supabase.from("cases").select("id", { count: "exact", head: true }),
    supabase.from("cases").select("id", { count: "exact", head: true }).in("status", COMPLETED_STATUSES),
    supabase.from("cases").select("id", { count: "exact", head: true }).in("status", PENDING_REVIEW_STATUSES),
    supabase.from("bills").select("id", { count: "exact", head: true }),
    supabase.from("support_tickets").select("id", { count: "exact", head: true }),
    supabase.from("payment_records").select("amount, refunded_amount").eq("status", "paid"),
    supabase
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .eq("role", "customer")
      .eq("status", "active"),
    supabase.from("payment_records").select("id", { count: "exact", head: true }).eq("status", "pending"),
    supabase
      .from("payment_records")
      .select("amount, refunded_amount, created_at")
      .eq("status", "paid")
      .gte("created_at", revenueWindowStart.toISOString()),
  ]);

  const totalRevenue = (paidPayments ?? []).reduce((sum, p) => sum + amountKept(p), 0);
  const openCases = (totalCases ?? 0) - (completedCases ?? 0);
  const revenueMonths = bucketRevenueByMonth(revenueHistory ?? [], REVENUE_MONTHS);
  const statusSegments = caseStatusSegments({
    total: totalCases ?? 0,
    completed: completedCases ?? 0,
    pendingReview: pendingReviewCases ?? 0,
  });

  const stats = [
    { label: "Total Cases", value: (totalCases ?? 0).toLocaleString(), tone: "text-gray-900" },
    { label: "Open Cases", value: openCases.toLocaleString(), tone: "text-gray-900" },
    { label: "Completed", value: (completedCases ?? 0).toLocaleString(), tone: "text-primary-600" },
    { label: "Pending Review", value: (pendingReviewCases ?? 0).toLocaleString(), tone: "text-accent-600" },
  ];

  const iconStats = [
    {
      shown: seesFinance,
      label: "Total Revenue",
      value: `$${totalRevenue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      trend: null,
      bg: "bg-primary-500",
      icon: WalletIcon,
    },
    {
      shown: seesCustomers,
      label: "Upload count",
      value: (uploadCount ?? 0).toLocaleString(),
      trend: null,
      bg: "bg-blue-500",
      icon: UploadsIcon,
    },
    {
      shown: seesCustomers,
      label: "Support tickets",
      value: (supportTicketCount ?? 0).toLocaleString(),
      trend: null,
      bg: "bg-accent-500",
      icon: SupportIcon,
    },
  ].filter((s) => s.shown);

  return (
    <div>
      {seesCustomers && (
        <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {stats.map((s) => (
            <div key={s.label} className="rounded-2xl bg-white p-5 shadow-sm">
              <p className="text-sm text-gray-400">{s.label}</p>
              <p className={`mt-2 text-2xl font-bold ${s.tone}`}>{s.value}</p>
            </div>
          ))}
        </div>
      )}

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        {iconStats.map((s) => {
          const Icon = s.icon;
          return (
            <div key={s.label} className="flex items-center gap-4 rounded-2xl bg-white p-5 shadow-sm">
              <span className={`flex h-11 w-11 items-center justify-center rounded-full text-white ${s.bg}`}>
                <Icon />
              </span>
              <div>
                <p className="flex items-center gap-2 text-sm text-gray-400">
                  {s.label}
                  {s.trend && <span className="text-primary-600">{s.trend}</span>}
                </p>
                <p className="text-xl font-bold text-gray-900">{s.value}</p>
              </div>
            </div>
          );
        })}
      </div>

      <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
        <div className="flex min-w-0 flex-col gap-4">
          <div className={`grid min-w-0 gap-4 ${seesFinance && seesCustomers ? "md:grid-cols-2" : ""}`}>
            {seesFinance && (
              <div className="min-w-0 rounded-2xl bg-white p-6 shadow-sm">
                <h2 className="mb-4 text-sm font-semibold text-gray-800">System Health & Reporting</h2>
                <RevenueChart months={revenueMonths} />
              </div>
            )}
            {seesCustomers && (
              <div className="min-w-0 rounded-2xl bg-white p-6 shadow-sm">
                <h2 className="mb-4 text-sm font-semibold text-gray-800">Case Status Distribution</h2>
                <DonutChart segments={statusSegments} />
              </div>
            )}
          </div>

          {seesCustomers && (
            <div className="min-w-0 rounded-2xl bg-white p-6 shadow-sm">
              <CaseTable />
            </div>
          )}
        </div>

        <OpsPanel
          activeAccounts={seesCustomers ? (activeAccounts ?? 0) : null}
          pendingPayments={seesFinance ? (pendingPayments ?? 0) : null}
        />
      </div>
    </div>
  );
}
