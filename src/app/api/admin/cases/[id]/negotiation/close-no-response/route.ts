import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { AutomationEngineError, getNegotiation } from "@/lib/automation-engine";
import { CaseStatusUpdateError, closeCaseForNoResponse } from "@/lib/closeNoResponse";
import { getDomainAccess, hasFullDomainAccess } from "@/lib/domainAccess";
import { isBackendConfigured } from "@/lib/aiStack";
import { REQUIRED_FOLLOW_UPS, canCloseForNoResponse } from "@/lib/negotiationStatus";
import { isCaseCompleted } from "@/lib/caseStatus";

// The ending for a case the provider never answered.
//
// Before this route existed there was none. The engine sent the dispute,
// then three 72-hour follow-ups, then stopped — and the case sat at
// `awaiting_response` indefinitely. The customer was told we were chasing,
// and nothing would ever say otherwise. For a hospital that simply ignores
// us, which is a normal outcome rather than an error, there was no way to
// finish and no way to hand them their documentation.
//
// The engine applies no guard of its own: POST /no-response/close closes
// whatever it is handed, whatever state it is in. So both conditions are
// checked here, against the engine's live view rather than our cached one:
//
//   1. the provider genuinely has not responded, and
//   2. all three follow-ups have actually gone out.
//
// Without (1) an admin could close a case mid-negotiation and we would tell
// the customer their provider ignored them when it had not. Without (2) we
// would give up early on a provider that was merely slow.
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
  // Same gate as approving a settlement: closing a case ends the client's
  // negotiation, so it needs full access to the negotiation domain rather
  // than merely an admin account.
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
  if (caseRow.status === "closed" || caseRow.status === "resolved" || caseRow.status === "paid") {
    return NextResponse.json({ error: "This case is already finished." }, { status: 409 });
  }

  // Read the body before anything else that can fail, but treat a missing
  // or unparseable one as "no reason given" rather than a bad request: the
  // reason is optional and the engine has its own default.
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

  // The same rule the admin screen uses to decide whether to offer the
  // button, so the two cannot drift into offering a close that is then
  // refused. The engine applies no guard of its own.
  const check = canCloseForNoResponse(negotiation, caseRow.status, isCaseCompleted);
  if (!check.closable) {
    if (check.reason === "provider_responded") {
      return NextResponse.json(
        {
          error: "This provider has responded, so the case can't be closed for non-response.",
          negotiationStatus: negotiation.status,
        },
        { status: 409 },
      );
    }
    if (check.reason === "already_finished") {
      return NextResponse.json({ error: "This case is already finished." }, { status: 409 });
    }
    return NextResponse.json(
      {
        error: `Only ${check.followUpsSent} of ${REQUIRED_FOLLOW_UPS} follow-ups have been sent. Wait for the sequence to finish.`,
        followUpsSent: check.followUpsSent,
      },
      { status: 409 },
    );
  }
  const followUpsSent = check.followUpsSent;

  // The close itself, shared with the sweep that now does this without an
  // admin once the chases are finished. See src/lib/closeNoResponse.ts.
  const admin = createAdminClient();
  let outcome;
  try {
    outcome = await closeCaseForNoResponse(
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
      // The engine has already closed its side. Failing quietly would
      // leave the two disagreeing with no sign of it, so this is reported
      // loudly and distinctly from a failure to reach the engine.
      console.error("Engine closed the negotiation but the case status did not update", id, err.reason);
      return NextResponse.json(
        { error: "The negotiation was closed but the case status did not update. Please re-check this case." },
        { status: 500 },
      );
    }
    if (err instanceof AutomationEngineError && err.status === 404) {
      return NextResponse.json({ error: "The negotiation service has no record of this case." }, { status: 409 });
    }
    console.error("Could not close case for no response", id, err);
    return NextResponse.json({ error: "We couldn't close the case. Please try again." }, { status: 502 });
  }

  const alreadyClosed = !outcome.closed;
  const emailed = outcome.emailed;
  const closed = outcome.negotiation;

  return NextResponse.json({
    ok: true,
    alreadyClosed,
    emailed,
    followUpsSent,
    negotiation: closed,
  });
}
