import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { AutomationEngineError, getNegotiation } from "@/lib/automation-engine";
import { CaseStatusUpdateError } from "@/lib/closeNoResponse";
import { closeCaseAsDisputed } from "@/lib/closeDisputed";
import { getDomainAccess, hasFullDomainAccess } from "@/lib/domainAccess";
import { isBackendConfigured } from "@/lib/aiStack";
import { canCloseAsDisputed } from "@/lib/negotiationStatus";
import { isCaseCompleted } from "@/lib/caseStatus";

// The ending for a case the provider answered and refused.
//
// The sibling of close-no-response, and deliberately not a flag on it.
// The two tell the customer opposite stories, write different entries
// into the case record, and guard on opposite conditions: that one
// refuses unless the provider stayed silent, this one refuses unless
// they spoke.
//
// Asked for on 2026-12-15, for the case that goes back and forth until a
// person decides it is not going anywhere: "manual case closing comes in
// through the admin, and the particular case moves to completed and we
// can communicate with the client that the provider is claiming no
// error."
//
// There is no follow-up count to check here. Chasing is what happens
// when nobody answers; somebody answered.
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
  // The same gate as the non-response close and as approving a
  // settlement: this ends the client's negotiation.
  if (!hasFullDomainAccess(await getDomainAccess(supabase, "negotiation"))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  if (!isBackendConfigured("automation-engine")) {
    return NextResponse.json({ error: "The negotiation service is unavailable." }, { status: 503 });
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, user_id, status, negotiation_id")
    .eq("id", id)
    .single();
  if (!caseRow) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!caseRow.negotiation_id) {
    return NextResponse.json({ error: "No negotiation has been started for this case." }, { status: 409 });
  }

  // Optional, and a missing or unparseable body means "no reason given"
  // rather than a bad request. The reason is written into the case
  // record, so it is worth having and not worth refusing over.
  let reason: string | undefined;
  try {
    const body = (await request.json()) as { reason?: unknown };
    if (typeof body?.reason === "string" && body.reason.trim()) {
      reason = body.reason.trim().slice(0, 1000);
    }
  } catch {
    reason = undefined;
  }

  let negotiation;
  try {
    negotiation = await getNegotiation(caseRow.negotiation_id);
  } catch (err) {
    console.error("Could not read the negotiation before closing case", id, err);
    return NextResponse.json(
      { error: "We couldn't reach the negotiation service. Please try again." },
      { status: 502 },
    );
  }

  // Checked against the engine's live view, not our cached copy: the
  // whole question is what the provider has actually done.
  const check = canCloseAsDisputed(negotiation, caseRow.status, isCaseCompleted);
  if (!check.closable) {
    if (check.reason === "provider_silent") {
      return NextResponse.json(
        {
          error:
            "This provider hasn't responded, so the case can't be closed as disputed. Close it for non-response instead.",
          negotiationStatus: negotiation.status,
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ error: "This case is already finished." }, { status: 409 });
  }

  const admin = createAdminClient();
  let outcome;
  try {
    outcome = await closeCaseAsDisputed(
      admin,
      {
        id: caseRow.id,
        user_id: caseRow.user_id,
        status: caseRow.status,
        negotiation_id: caseRow.negotiation_id,
      },
      reason,
    );
  } catch (err) {
    if (err instanceof CaseStatusUpdateError) {
      // The engine has already closed its side, so the two now disagree
      // and a person has to look. Distinct from a failure to reach it.
      console.error("Engine closed the negotiation but the case status did not update", id, err.reason);
      return NextResponse.json(
        { error: "The negotiation was closed but the case status did not update. Please re-check this case." },
        { status: 500 },
      );
    }
    if (err instanceof AutomationEngineError && err.status === 404) {
      return NextResponse.json({ error: "The negotiation service has no record of this case." }, { status: 409 });
    }
    if (err instanceof AutomationEngineError && err.status === 409) {
      // The engine applies the same rule and saw a different answer --
      // a reply that arrived between our read and this call, or the
      // reverse. Its view wins; it is the one that owns the thread.
      return NextResponse.json(
        { error: "The negotiation service says this provider hasn't responded. Re-check the case." },
        { status: 409 },
      );
    }
    console.error("Could not close case as disputed", id, err);
    return NextResponse.json({ error: "We couldn't close the case. Please try again." }, { status: 502 });
  }

  return NextResponse.json({
    ok: true,
    alreadyClosed: !outcome.closed,
    emailed: outcome.emailed,
    negotiation: outcome.negotiation,
  });
}
