import { notFound } from "next/navigation";
import AccessRestricted from "@/components/admin/AccessRestricted";
import { getDomainAccess, hasDomainAccess } from "@/lib/domainAccess";
import { renderDocumentAnalysis } from "@/lib/documentAnalysisPage";
import { createClient } from "@/lib/supabase/server";

// The customer's analysis, read by staff without leaving the admin
// dashboard. Read-only: Re-scan, Proceed and editing are the customer's.
export default async function AdminCaseAnalysisPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();
  if (!hasDomainAccess(await getDomainAccess(supabase, "client_data"))) {
    return <AccessRestricted />;
  }

  const { data: caseRow } = await supabase.from("cases").select("bill_id").eq("id", id).maybeSingle();
  if (!caseRow?.bill_id) {
    notFound();
  }
  return renderDocumentAnalysis(caseRow.bill_id, id);
}
