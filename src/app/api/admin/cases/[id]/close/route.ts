import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { CaseStatusUpdateError } from "@/lib/closeNoResponse";
import { closeCaseAdministratively } from "@/lib/closeAdministrative";
import { getDomainAccess, hasFullDomainAccess } from "@/lib/domainAccess";
import { closeReasonRequiresNote, isAdministrativeCloseReason } from "@/lib/caseCloseReasons";
import { isCaseCompleted } from "@/lib/caseStatus";

// Closing a case for a reason that is not a verdict on the provider.
//
// Not under /negotiation/ like its two siblings, and that is the point:
// most of what this close is for has no negotiation at all. A duplicate
// caught before dispatch, a bill the client settled themselves, one the
// insurer reprocessed -- those cases never reach the engine, and the two
// existing closes both require a negotiation id before they will do
// anything.
//
// It also does not call the engine to decide whether closing is allowed.
// The other two must: their whole guard is what the provider has done,
// and only the engine knows. Here the answer does not depend on the
// provider, so a sleeping engine is not a reason to refuse -- it would
// make the close unavailable exactly when a case most needs ending by
// hand.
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
  // The same gate as the other two closes and as approving a settlement:
  // this ends the client's case and emails them about it.
  if (!hasFullDomainAccess(await getDomainAccess(supabase, "negotiation"))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  // The reason is required and must be one we know. Unlike the optional
  // free-text reason on the other two closes, this one decides what the
  // customer is told, so an unrecognised value cannot be shrugged off as
  // "no reason given".
  let reason: unknown;
  let note: string | undefined;
  try {
    const body = (await request.json()) as { reason?: unknown; note?: unknown };
    reason = body?.reason;
    if (typeof body?.note === "string" && body.note.trim()) {
      note = body.note.trim().slice(0, 1000);
    }
  } catch {
    return NextResponse.json({ error: "A close reason is required." }, { status: 400 });
  }
  if (!isAdministrativeCloseReason(reason)) {
    return NextResponse.json({ error: "That is not a close reason we recognise." }, { status: 400 });
  }
  if (closeReasonRequiresNote(reason) && !note) {
    // Otherwise the case file records "other" and nothing else, and the
    // only account of what happened is gone.
    return NextResponse.json({ error: "This reason needs a note explaining it." }, { status: 400 });
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, user_id, status, negotiation_id")
    .eq("id", id)
    .single();
  if (!caseRow) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (isCaseCompleted(caseRow.status)) {
    return NextResponse.json({ error: "This case is already finished." }, { status: 409 });
  }

  const admin = createAdminClient();
  let outcome;
  try {
    outcome = await closeCaseAdministratively(
      admin,
      {
        id: caseRow.id,
        user_id: caseRow.user_id,
        status: caseRow.status,
        negotiation_id: caseRow.negotiation_id,
      },
      { reason, note },
    );
  } catch (err) {
    if (err instanceof CaseStatusUpdateError) {
      console.error("Could not write the closed status for case", id, err.reason);
      return NextResponse.json(
        { error: "We couldn't close the case. Please try again." },
        { status: 500 },
      );
    }
    console.error("Could not close case", id, err);
    return NextResponse.json({ error: "We couldn't close the case. Please try again." }, { status: 502 });
  }

  return NextResponse.json({
    ok: true,
    alreadyClosed: !outcome.closed,
    emailed: outcome.emailed,
    // Surfaced rather than swallowed: the case is closed either way, but
    // an engine that could not be told may keep answering the provider,
    // and the person who closed it should know that happened.
    autopilotStopped: outcome.autopilotStopped,
  });
}
