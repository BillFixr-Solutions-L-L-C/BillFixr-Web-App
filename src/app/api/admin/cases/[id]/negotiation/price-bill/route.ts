import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { AutomationEngineError, priceHeldBill } from "@/lib/automation-engine";
import { getDomainAccess, hasFullDomainAccess } from "@/lib/domainAccess";
import { isBackendConfigured } from "@/lib/aiStack";
import { syncSettlementFigures } from "@/lib/settlementFigures";

// Saying what a withheld bill is worth.
//
// Not accept-settlement: that agrees a figure with the provider and asks
// them for a corrected bill. Here the corrected bill is already in hand
// and only its balance is missing, so asking for it again would be wrong.
//
// `amount` is the balance printed on the bill. Null asks the engine to
// read the bill again.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const { data: caller } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (caller?.role !== "admin") {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!hasFullDomainAccess(await getDomainAccess(supabase, "negotiation"))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!isBackendConfigured("automation-engine")) {
    return NextResponse.json({ error: "The negotiation service is unavailable." }, { status: 503 });
  }

  const body = (await request.json().catch(() => null)) as { amount?: unknown } | null;
  let amount: number | null = null;
  // Only an explicit null means "read it again". A missing or malformed
  // amount is a mistake, and must not become a different action.
  if (body?.amount !== null) {
    if (typeof body?.amount !== "number" || !Number.isFinite(body.amount) || body.amount < 0) {
      return NextResponse.json({ error: "Enter the balance shown on the bill." }, { status: 400 });
    }
    amount = Math.round(body.amount * 100) / 100;
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, negotiation_id, savings_found, adjusted_total")
    .eq("id", id)
    .single();
  if (!caseRow) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!caseRow.negotiation_id) {
    return NextResponse.json({ error: "No negotiation has been started for this case." }, { status: 409 });
  }

  let result;
  try {
    result = await priceHeldBill(caseRow.negotiation_id, amount);
  } catch (err) {
    if (err instanceof AutomationEngineError && (err.status === 404 || err.status === 409)) {
      return NextResponse.json({ error: "There is no bill waiting for an amount on this case." }, { status: 409 });
    }
    console.error("Could not price the held bill for case", id, err);
    return NextResponse.json({ error: "We couldn't record the amount. Please try again." }, { status: 502 });
  }

  if (result.outcome === "priced") {
    try {
      await syncSettlementFigures(createAdminClient(), caseRow, result.negotiation);
    } catch (err) {
      // The engine holds the figure, and the next read of the case
      // rewrites these columns from it.
      console.error("Priced the bill but could not write the figures for case", id, err);
    }
  }

  return NextResponse.json({ outcome: result.outcome });
}
