import type { SupabaseClient } from "@supabase/supabase-js";
import { setAutopilot } from "@/lib/automation-engine";
import { sendEmail } from "@/lib/email";
import { renderEmailCard, emailParagraph } from "@/lib/emailTemplate";
import { emailCopy, fillCopy } from "@/lib/emailCopy";
import { customerLanguage } from "@/lib/language";
import { escapeHtml } from "@/lib/html";
import { notifyCustomer } from "@/lib/customerNotifications";
import { CaseStatusUpdateError } from "@/lib/closeNoResponse";
import { closeReasonClientLine, type AdministrativeCloseReason } from "@/lib/caseCloseReasons";

// Ending a case for a reason that is not about what the provider did.
//
// Reported 2026-12-21: "Reason of closing this case to move it to
// complete can't be only one, there are other reasons why the admin may
// need to close a case."
//
// The two endings that existed were both verdicts on the provider, and
// each refused unless the provider had behaved the right way -- one needs
// silence and three spent follow-ups, the other needs a reply. A case the
// client asked us to drop, a duplicate, a bill they settled themselves,
// one the insurer reprocessed: none of those could be closed at all, at
// any point, by anyone.
//
// Shaped like its two siblings: engine first, then a conditional status
// update so two callers racing cannot both email, then the notification
// and the email.
//
// What differs is the engine call. There is no "closed administratively"
// on the negotiation and this does not invent one -- closing it as
// no-response or as disputed would write a verdict on a provider who has
// not earned either. Autopilot is switched off instead, which is the true
// statement: we have stopped, and the provider neither refused nor
// ignored us. Recording a verdict the engine would then repeat to the
// customer is the thing being avoided.
//
// No success fee, ever. The fee is a share of a reduction and this close
// means we did not deliver one.

export type AdministrativeCloseOutcome = {
  /** False when another caller got there first; nothing was sent. */
  closed: boolean;
  emailed: boolean;
  /** False when the case had no negotiation, or the engine could not be
   *  reached. Not a failure -- see below. */
  autopilotStopped: boolean;
};

export async function closeCaseAdministratively(
  admin: SupabaseClient,
  caseRow: { id: string; user_id: string; status: string; negotiation_id: string | null },
  close: { reason: AdministrativeCloseReason; note?: string },
): Promise<AdministrativeCloseOutcome> {
  // Best effort, and deliberately not fatal.
  //
  // Unlike its two siblings this is not a state change on the
  // negotiation, so there is no "the two sides now disagree" to protect
  // against -- an engine we could not reach keeps answering the provider
  // for a while, which is untidy, and a close that refuses to happen
  // because a free-tier service is asleep is worse. The engine is also
  // skipped entirely for a case that never started a negotiation, which
  // is most of what this close is for.
  let autopilotStopped = false;
  if (caseRow.negotiation_id) {
    try {
      await setAutopilot(caseRow.negotiation_id, false);
      autopilotStopped = true;
    } catch (err) {
      console.error("Closed case", caseRow.id, "but could not stop autopilot on its negotiation", err);
    }
  }

  // Conditional on the status we read, so an admin clicking twice, or two
  // admins clicking at once, cannot both close it and both email the
  // customer. The second update matches no row.
  //
  // `closed`, not `closed_no_errors`: that status carries the
  // provider-disputed story and its own customer copy, and borrowing it
  // would put words in the provider's mouth.
  const { data: updated, error } = await admin
    .from("cases")
    .update({
      status: "closed",
      closed_reason: close.reason,
      closed_note: close.note ?? null,
      closed_at: new Date().toISOString(),
    })
    .eq("id", caseRow.id)
    .eq("status", caseRow.status)
    .select("id");
  if (error) throw new CaseStatusUpdateError(error);

  const closed = Boolean(updated && updated.length > 0);
  if (!closed) {
    return { closed: false, emailed: false, autopilotStopped };
  }

  // communication_language, not the display cookie: what they chose on
  // their first visit is what we write to them in.
  const { data: profile } = await admin
    .from("profiles")
    .select("name, email, communication_language")
    .eq("id", caseRow.user_id)
    .single();
  const language = customerLanguage(profile ?? {});

  await notifyCustomer(admin, {
    userId: caseRow.user_id,
    type: "case_closed_administratively",
    language,
  });

  let emailed = false;
  if (profile?.email) {
    try {
      const copy = emailCopy("closedAdministratively", language);
      // The reason goes in as text and is escaped with the rest of the
      // body, not before it -- escaping first would double-escape.
      const body = fillCopy(copy.body, { reason: closeReasonClientLine(close.reason, language) });
      await sendEmail({
        to: profile.email,
        subject: copy.subject,
        html: renderEmailCard({
          title: copy.heading,
          heading: copy.heading,
          bodyHtml: emailParagraph(escapeHtml(body)),
          // Completed, not the active case list: the case has just left it.
          cta: { text: copy.cta, href: "https://billfixr.com/dashboard/completed" },
        }),
      });
      emailed = true;
    } catch (err) {
      // The case is closed either way. Not telling them is worth a log
      // line, not an error on a completed action.
      console.error("Could not email the customer about the closure of case", caseRow.id, err);
    }
  }

  // The internal note is never sent. It is an account for the team of why
  // this was done, and may name another case, a phone call, or a judgement
  // about the client -- none of which belongs in their inbox.
  return { closed: true, emailed, autopilotStopped };
}
