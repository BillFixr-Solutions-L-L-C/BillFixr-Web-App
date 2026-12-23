import type { SupabaseClient } from "@supabase/supabase-js";

import { isBackendConfigured } from "@/lib/aiStack";
import {
  AutomationEngineTimeoutError,
  auditBill,
  findNegotiationForCase,
  getNegotiation,
  startNegotiation,
} from "@/lib/automation-engine";
import { applyBillOverrides, storedBillData } from "@/lib/engineBillData";
import { withEngineRetry } from "@/lib/engineRetry";
import { openPixelUrl } from "@/lib/letterOpenPixel";
import type { AutomationNegotiation } from "@/types/automation-engine";
import { notifyCustomer } from "@/lib/customerNotifications";

// Starting a negotiation is the one call in this app that makes the
// engine write to a real hospital, so it lives in one place with its
// guards attached instead of being re-derived by each caller. Two call
// it: the end of the scan, which is the first moment every precondition
// actually holds, and the case's own POST route for a manual retry.
//
// Every read here uses the service role. bill_extractions has RLS on
// with no policies by design (migration 20261003000000), so a
// session-scoped client reads nothing from it — the POST route used to
// read it that way and therefore refused every single case as "this
// bill hasn't been read yet", which no test caught because the mock
// client has no RLS. Ownership is the caller's job: the route checks it
// before calling in, and the scan has already checked it to get here.

export type NegotiationNotStarted =
  | "engine_unavailable"
  | "already_started"
  | "no_provider_email"
  | "commitment_fee_unpaid"
  | "bill_not_read"
  // Every letter this sends is signed "Authorized Representative on
  // behalf of <patient>". Before 2026-12-23 nothing stood behind that
  // sentence. Now it does, and this is the gate that keeps it true.
  | "hipaa_authorization_missing";

export type StartNegotiationResult =
  | { started: true; negotiation: AutomationNegotiation }
  | { started: false; blocked: NegotiationNotStarted }
  | { started: false; failed: "engine_refused"; cause: unknown }
  | { started: false; failed: "engine_timeout"; cause: unknown }
  | { started: false; failed: "link_lost"; negotiationId: string; cause: unknown };

export type StartableCase = {
  id: string;
  bill_id: string | null;
  negotiation_id: string | null;
  appeal_letter_text?: string | null;
};

export async function startNegotiationForCase(
  admin: SupabaseClient,
  caseRow: StartableCase,
): Promise<StartNegotiationResult> {
  if (!isBackendConfigured("automation-engine")) {
    return { started: false, blocked: "engine_unavailable" };
  }
  // Not a failure: the negotiation exists, which is what the caller
  // wanted. A second start would strand the first along with any letters
  // it had already sent.
  if (caseRow.negotiation_id) {
    return { started: false, blocked: "already_started" };
  }

  const { data: bill } = await admin
    .from("bills")
    .select("id, provider_name, provider_email, provider_support_email, service_date, statement_date, analysis_result")
    .eq("id", caseRow.bill_id ?? "")
    .maybeSingle();
  if (!bill?.provider_email) {
    return { started: false, blocked: "no_provider_email" };
  }

  // Same gate the appeal letter uses: nothing goes to a provider on a
  // case that has not been paid for.
  const { data: paidFee } = await admin
    .from("payment_records")
    .select("processor_ref")
    .eq("bill_id", caseRow.bill_id)
    .eq("type", "commitment_fee")
    .eq("status", "paid")
    .maybeSingle();
  if (!paidFee) {
    return { started: false, blocked: "commitment_fee_unpaid" };
  }

  // The patient's own authorisation to act for them, under 45 CFR
  // 164.508. A provider is entitled to refuse to discuss an account with
  // anyone who has not got one, and we are not entitled to ask them to.
  // Revoked rows are kept as the record of what was authorised while it
  // stood, so a live authorisation is specifically one not yet revoked.
  const { data: authorization } = await admin
    .from("hipaa_authorizations")
    .select("patient_dob, authorization_text")
    .eq("bill_id", caseRow.bill_id)
    .is("revoked_at", null)
    .maybeSingle();
  if (!authorization?.authorization_text) {
    return { started: false, blocked: "hipaa_authorization_missing" };
  }

  // The engine audits structured bill data, which is what the extraction
  // step produced. Without it there is nothing to negotiate from.
  const { data: stored } = await admin
    .from("bill_extractions")
    .select("engine_result, result")
    .eq("bill_id", caseRow.bill_id)
    .maybeSingle();
  // Prefers the engine's own reading, which carries the CPT and revenue
  // codes several audit rules are built on; falls back to the older
  // ai-service reading so a bill read before 2026-11-10 still negotiates.
  const rawBillData = storedBillData(stored);
  if (!rawBillData) {
    return { started: false, blocked: "bill_not_read" };
  }
  const analysisHeader = (bill.analysis_result ?? null) as
    | { accountNumber?: unknown; memberName?: unknown }
    | null;
  const billData = applyBillOverrides(rawBillData, {
    providerName: bill.provider_name,
    patientName: analysisHeader?.memberName,
    accountNumber: analysisHeader?.accountNumber,
    serviceDate: bill.service_date,
    statementDate: bill.statement_date,
  });

  const { data: settings } = await admin
    .from("app_settings")
    .select("success_fee_percentage")
    .eq("id", 1)
    .maybeSingle();
  const feeRate = Number(settings?.success_fee_percentage);

  const deadline = Date.now() + 240_000;
  let negotiation: AutomationNegotiation;
  try {
    // Already in the engine's own shape -- flat `total_billed`, `cpt_code`
    // -- whichever reading it came from. Handing the ai-service's nested
    // shape over untranslated audits as a $0 bill with no charges and
    // reports nothing wrong. See src/lib/engineBillData.ts.
    // Has the engine already got one for this case?
    //
    // cases.negotiation_id is written AFTER the engine answers, so a
    // start that timed out -- or whose response was lost -- leaves a real
    // negotiation, with a letter already sent, that this app cannot see.
    // Without this check the customer presses Proceed again and the
    // provider gets a second letter about the same bill. That is the one
    // mistake in this flow nobody can take back.
    const existing = await withEngineRetry(() => findNegotiationForCase(caseRow.id), { deadline });
    if (existing) {
      negotiation = await withEngineRetry(() => getNegotiation(existing.id), { deadline });
    } else {
      const audit = await withEngineRetry(() => auditBill(billData), { deadline });
      const editedLetter = typeof caseRow.appeal_letter_text === "string" ? caseRow.appeal_letter_text.trim() : "";
      negotiation = await withEngineRetry(
        () =>
          startNegotiation({
            auditResult: audit,
            // The opening position, not the one we expect to settle at — the
            // engine negotiates up from here.
            initialOffer: audit.settlement_options.aggressive_offer,
            ...(editedLetter ? { disputeLetter: editedLetter } : {}),
            hospitalEmail: bill.provider_email,
            supportEmail: bill.provider_support_email ?? undefined,
            caseId: caseRow.id,
            // Minted here because the signing key is the web app's: the
            // engine stores this and reuses it for every letter.
            openPixelUrl: openPixelUrl(caseRow.id),
            commitmentPaymentRef: paidFee.processor_ref ?? caseRow.id,
            // The signed text verbatim, and the date of birth the
            // provider will check it against. The engine encloses this
            // with the dispute; it no longer renders a form of its own
            // for anything that gets sent.
            hipaaAuthorization: authorization.authorization_text,
            patientDob: authorization.patient_dob,
            completionFeeRate: Number.isFinite(feeRate) ? feeRate / 100 : undefined,
          }),
        { deadline },
      );
    }
  } catch (cause) {
    // A timeout is not a refusal. The engine may be waking up, or simply
    // slow, and trying again shortly is the right advice -- which it is
    // not for a bill the engine will not accept. They were the same
    // answer until 2026-11-24, so a customer whose start timed out was
    // told the same thing as one whose bill was rejected.
    if (cause instanceof AutomationEngineTimeoutError) {
      return { started: false, failed: "engine_timeout", cause };
    }
    return { started: false, failed: "engine_refused", cause };
  }

  // Written before anything else happens: a lost link leaves the engine
  // writing to a hospital on a negotiation nothing in this app can find.
  //
  // Conditional on negotiation_id still being null, so two starts racing
  // cannot overwrite each other's link — the loser reports link_lost and
  // its negotiation id reaches the log rather than disappearing.
  const { data: linked, error: linkError } = await admin
    .from("cases")
    .update({
      negotiation_id: negotiation.id,
      // The engine sends the first dispute letter itself as part of
      // starting, so the case has genuinely moved past "scanning".
      // Stamping letter_sent_at also stops the manual send-letter route
      // adding a second letter to the same bill.
      status: "letter_sent",
      letter_sent_at: new Date().toISOString(),
      provider_email: bill.provider_email,
    })
    .eq("id", caseRow.id)
    .is("negotiation_id", null)
    // user_id comes back from the update that already had to run, rather
    // than from a second read or a wider StartableCase every caller would
    // have to remember to select.
    .select("id, user_id");

  if (!linkError && linked && linked.length === 1) {
    // Only the start that won the `negotiation_id is null` race gets here,
    // so the customer is told once that we have written to their provider.
    await notifyCustomer(admin, { userId: linked[0].user_id as string, type: "letter_sent" });
  }

  if (linkError || !linked || linked.length === 0) {
    return {
      started: false,
      failed: "link_lost",
      negotiationId: negotiation.id,
      cause: linkError ?? "another start linked a negotiation first",
    };
  }

  // The appeal letter is not a separate draft on the engine path: the
  // engine writes it and sends it as part of starting, so the text is
  // read back here. That makes cases.appeal_letter_text the letter the
  // provider actually received rather than a second draft nobody sent.
  //
  // This used to live in the scan route, which was the only caller that
  // started a negotiation. Since 2026-11-18 the scan stops at the
  // analysis and the customer's Proceed starts the negotiation, so the
  // readback belongs with the start itself -- otherwise whichever caller
  // was not updated silently leaves the case with no copy of its own
  // letter.
  try {
    let letter = (negotiation.messages ?? []).find(
      (m) => m.direction === "OUTBOUND" && m.content_markdown,
    )?.content_markdown;
    if (!letter) {
      const sent = await getNegotiation(negotiation.id);
      letter = (sent?.messages ?? []).find(
        (m) => m.direction === "OUTBOUND" && m.content_markdown,
      )?.content_markdown;
    }
    if (letter) {
      await admin.from("cases").update({ appeal_letter_text: letter }).eq("id", caseRow.id);
    }
  } catch (cause) {
    // The letter went out either way. Not holding a copy of it is worth a
    // log line, not a failed start -- reporting failure here would tell
    // the customer nothing was sent when something was.
    console.error("Could not store the sent letter for case", caseRow.id, cause);
  }

  return { started: true, negotiation };
}

/**
 * Flattens a result for an API response and for logging. `running` folds
 * `already_started` in with success, because both mean a letter is out
 * and the caller has nothing left to do; `reason` is the tag, never
 * `cause`, which can carry an engine response and is for logs only.
 */
export function negotiationSummary(result: StartNegotiationResult): { running: boolean; reason: string | null } {
  if (result.started) return { running: true, reason: null };
  if ("blocked" in result) {
    return { running: result.blocked === "already_started", reason: result.blocked };
  }
  return { running: false, reason: result.failed };
}
