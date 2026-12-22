import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getNegotiation } from "@/lib/automation-engine";
import { syncCaseFromNegotiation } from "@/lib/caseStatusSync";
import { isBackendConfigured } from "@/lib/aiStack";
import { withEngineRetry } from "@/lib/engineRetry";
import { COMPLETED_STATUSES } from "@/lib/caseStatus";

// Reconciles every case in the signed-in customer's list, not just the
// one they happen to have open.
//
// Why this exists. The engine owns the negotiation; `cases.status` is a
// copy of what it last told us. Until now that copy was refreshed in
// exactly two places: the per-case GET at
// /api/dashboard/cases/[id]/negotiation, which only runs once a customer
// clicks into that case, and the nightly cron sweep. So the Active Case
// list -- which reads `cases.status` and nothing else -- showed "Pending"
// in the Provider Response column for up to a day after the provider had
// written back, and showed it for every case except the one just opened.
//
// Found on 2026-12-18 from a customer's screenshot: two cases reading
// "Pending" whose providers had replied on 2026-12-15 at 13:28 and
// 13:41. Both negotiations were sitting in the engine at HELD_FOR_REVIEW
// / IN_REVIEW with the reply already read and filed.
//
// This is the list's equivalent of reconcile-on-read, and it reuses the
// same syncCaseFromNegotiation, so the two paths cannot drift: one
// notification per case, written server-side, whichever path gets there
// first.

// Render's free tier sheds requests while it wakes, so a sweep of a
// dozen cases can spend real time. Kept well inside the platform limit
// so the response is returned rather than the function cut off.
export const maxDuration = 60;

// Read per call, never bound at module load -- the bug this codebase has
// produced five times. See src/lib/engineRetry.ts.
function budgetMs(): number {
  return Number(process.env.LIST_RECONCILE_BUDGET_MS ?? 25_000);
}

// Enough left to be worth starting another case: one read plus a retry.
function perCaseMs(): number {
  return Number(process.env.LIST_RECONCILE_PER_CASE_MS ?? 8_000);
}

// The newest cases first. A customer watching for a reply is watching
// the case they just filed, and the budget may not reach the bottom of a
// long list.
const MAX_CASES = 12;

export async function GET() {
  const deadline = Date.now() + budgetMs();

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  if (!isBackendConfigured("automation-engine")) {
    // Not an error. Before the engine is wired there is nothing to ask,
    // and the list is already showing everything we know.
    return NextResponse.json({ skipped: "automation engine is not configured", changed: [] });
  }

  // Only what could still move. A case already at response_received or
  // beyond has nothing to learn here, and one with no negotiation_id is
  // not being run by the engine at all.
  //
  // Read through the user's own client, so RLS decides what they can
  // see; the admin client below is used only for the write, which RLS
  // would otherwise refuse.
  const { data: cases, error } = await supabase
    .from("cases")
    .select("id, user_id, status, negotiation_id, savings_found, adjusted_total, last_provider_reply_at")
    .eq("user_id", user.id)
    .not("negotiation_id", "is", null)
    .not("status", "in", `(${[...COMPLETED_STATUSES, "response_received"].join(",")})`)
    .order("created_at", { ascending: false })
    .limit(MAX_CASES);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const admin = createAdminClient();
  const changed: string[] = [];
  let checked = 0;
  let deferred = 0;
  let unreachable = 0;

  for (const caseRow of cases ?? []) {
    // Stop starting cases we cannot finish. Being deferred to the next
    // load is honest; being cut off mid-case loses the write.
    if (deadline - Date.now() < perCaseMs()) {
      deferred += 1;
      continue;
    }
    try {
      const negotiation = await withEngineRetry(
        () => getNegotiation(caseRow.negotiation_id as string),
        { deadline },
      );
      checked += 1;
      const result = await syncCaseFromNegotiation(admin, caseRow, negotiation);
      if (result.changed) changed.push(caseRow.id);
    } catch (err) {
      // One unreachable case must not cost the rest of the list. The
      // engine sheds requests at random on the free tier.
      unreachable += 1;
      console.error("Could not reconcile case", caseRow.id, err);
    }
  }

  return NextResponse.json({ changed, checked, deferred, unreachable });
}
