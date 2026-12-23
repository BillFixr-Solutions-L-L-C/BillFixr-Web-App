import type { SupabaseClient } from "@supabase/supabase-js";
import { closeForNoResponse } from "@/lib/automation-engine";
import { sendEmail } from "@/lib/email";
import { renderEmailCard, emailParagraph } from "@/lib/emailTemplate";
import { emailCopy } from "@/lib/emailCopy";
import { customerLanguage } from "@/lib/language";
import { escapeHtml } from "@/lib/html";
import { notifyCustomer } from "@/lib/customerNotifications";

// Ending a case the provider never answered, in one place.
//
// This used to live only inside the admin route, so the ending existed
// only if a person pressed a button. Asked for on 2026-12-03: a case with
// no reply completes by itself once the chases are done, and an admin can
// still force it. Two callers, one path -- because the half that matters
// to the customer is the email, and two copies of that drift into two
// different endings for the same situation.
//
// The guards are NOT here. They differ by caller: the admin route refuses
// with an explanatory status code, the sweep simply moves on. Both check
// `canCloseForNoResponse` before calling this.

/** The engine closed its side but our row did not follow.
 *
 *  Its own type because the caller has to tell it apart: the engine has
 *  already acted, so this is not "we could not close the case, try again"
 *  -- the two sides now disagree and a person has to look. The admin route
 *  answers 500 for this and 502 for a failure to reach the engine at all. */
export class CaseStatusUpdateError extends Error {
  constructor(readonly reason: unknown) {
    super("The negotiation was closed but the case status did not update.");
    this.name = "CaseStatusUpdateError";
  }
}

export type CloseOutcome = {
  /** False when another caller got there first; nothing was sent. */
  closed: boolean;
  emailed: boolean;
  negotiation: unknown;
};

export async function closeCaseForNoResponse(
  admin: SupabaseClient,
  caseRow: { id: string; user_id: string; status: string; negotiation_id: string },
  reason?: string,
): Promise<CloseOutcome> {
  // The engine first. If this throws, nothing local has changed and the
  // next run tries again; closing our side first would leave a case we
  // call finished against a negotiation still chasing.
  const negotiation = await closeForNoResponse(caseRow.negotiation_id, reason);

  // Conditional on the status we read, so two callers racing -- an admin
  // clicking while the sweep runs -- cannot both close it and both email
  // the customer. The second update matches no row.
  const { data: updated, error } = await admin
    .from("cases")
    // The reason is written alongside the status now. It used to be
    // encoded IN the status -- `closed` meant non-response -- which stops
    // working as soon as more than one reason maps onto `closed`, which
    // is what closeAdministrative.ts adds.
    .update({ status: "closed", closed_reason: "provider_no_response", closed_at: new Date().toISOString() })
    .eq("id", caseRow.id)
    .eq("status", caseRow.status)
    .select("id");
  if (error) throw new CaseStatusUpdateError(error);

  const closed = Boolean(updated && updated.length > 0);
  if (!closed) {
    return { closed: false, emailed: false, negotiation };
  }

  // communication_language, not the display cookie: what they chose on
  // their first visit is what we write to them in. See lib/language.ts.
  const { data: profile } = await admin
    .from("profiles")
    .select("name, email, communication_language")
    .eq("id", caseRow.user_id)
    .single();

  await notifyCustomer(admin, {
    userId: caseRow.user_id,
    type: "case_closed_no_response",
    language: customerLanguage(profile ?? {}),
  });

  let emailed = false;
  if (profile?.email) {
    try {
      const copy = emailCopy("closedNoResponse", customerLanguage(profile));
      await sendEmail({
        to: profile.email,
        subject: copy.subject,
        html: renderEmailCard({
          title: copy.heading,
          heading: copy.heading,
          bodyHtml: emailParagraph(escapeHtml(copy.body)),
          cta: { text: copy.cta, href: "https://billfixr.com/dashboard/case" },
        }),
      });
      emailed = true;
    } catch (err) {
      // The case is closed either way. Not telling them is worth a log
      // line, not an error on a completed action.
      console.error("Could not email the customer about the closure of case", caseRow.id, err);
    }
  }

  return { closed: true, emailed, negotiation };
}
