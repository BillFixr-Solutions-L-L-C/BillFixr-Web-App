import type { SupabaseClient } from "@supabase/supabase-js";
import { closeAsProviderDisputed } from "@/lib/automation-engine";
import { sendEmail } from "@/lib/email";
import { renderEmailCard, emailParagraph } from "@/lib/emailTemplate";
import { emailCopy } from "@/lib/emailCopy";
import { customerLanguage } from "@/lib/language";
import { escapeHtml } from "@/lib/html";
import { notifyCustomer } from "@/lib/customerNotifications";
import { CaseStatusUpdateError } from "@/lib/closeNoResponse";

// Ending a case the provider answered and refused.
//
// Asked for on 2026-12-15: "if the provider response is not positive or
// going in line with the call out the engine did in the dispute, the
// engine will continue to prove its point, and if it continues like that,
// like back and forth, that is when manual case closing comes in through
// the admin, and the particular case moves to completed and we can
// communicate with the client that the provider is claiming no error, we
// then tell them they have access to all files on the case under
// completed case folder."
//
// Until now there was no way to write that ending. `closed_no_errors` was
// declared in COMPLETED_STATUSES and carried customer-facing copy
// ("Closed — no errors were found, so no fee was charged") and **nothing
// in the codebase ever set it**. The only close an admin had was the
// non-response one, which tells the customer their provider ignored them
// -- false here, and false in the case file they are then invited to
// download and take to a regulator.
//
// Shaped like closeCaseForNoResponse deliberately: engine first, then a
// conditional status update so two callers racing cannot both email, then
// the notification and the email. The guard is NOT here -- see
// canCloseAsDisputed, checked by the route.

export type DisputedCloseOutcome = {
  /** False when another caller got there first; nothing was sent. */
  closed: boolean;
  emailed: boolean;
  negotiation: unknown;
};

export async function closeCaseAsDisputed(
  admin: SupabaseClient,
  caseRow: { id: string; user_id: string; status: string; negotiation_id: string },
  reason?: string,
): Promise<DisputedCloseOutcome> {
  // The engine first. If this throws, nothing local has changed and it
  // can be tried again; closing our side first would leave a case we call
  // finished against a negotiation still running.
  const negotiation = await closeAsProviderDisputed(caseRow.negotiation_id, reason);

  // `closed_no_errors`, not `closed`: the two endings are told to the
  // customer differently and have to stay apart afterwards. This is the
  // status that already had the copy and never had a writer.
  const { data: updated, error } = await admin
    .from("cases")
    .update({
      status: "closed_no_errors",
      closed_reason: "provider_disputed",
      closed_at: new Date().toISOString(),
    })
    .eq("id", caseRow.id)
    .eq("status", caseRow.status)
    .select("id");
  if (error) throw new CaseStatusUpdateError(error);

  const closed = Boolean(updated && updated.length > 0);
  if (!closed) {
    return { closed: false, emailed: false, negotiation };
  }

  // communication_language, not the display cookie: what they chose on
  // their first visit is what we write to them in.
  const { data: profile } = await admin
    .from("profiles")
    .select("name, email, communication_language")
    .eq("id", caseRow.user_id)
    .single();

  await notifyCustomer(admin, {
    userId: caseRow.user_id,
    type: "case_closed_provider_disputed",
    language: customerLanguage(profile ?? {}),
  });

  let emailed = false;
  if (profile?.email) {
    try {
      const copy = emailCopy("closedProviderDisputed", customerLanguage(profile));
      await sendEmail({
        to: profile.email,
        subject: copy.subject,
        html: renderEmailCard({
          title: copy.heading,
          heading: copy.heading,
          bodyHtml: emailParagraph(escapeHtml(copy.body)),
          // Completed, not the active case list: the case has just left
          // it, and this link is the "completed case folder" the customer
          // is being told their files are in.
          cta: { text: copy.cta, href: "https://billfixr.com/dashboard/completed" },
        }),
      });
      emailed = true;
    } catch (err) {
      // The case is closed either way. Not telling them is worth a log
      // line, not an error on a completed action.
      console.error("Could not email the customer about the disputed closure of case", caseRow.id, err);
    }
  }

  return { closed: true, emailed, negotiation };
}
