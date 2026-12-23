import { sendEmail } from "@/lib/email";
import { emailCopy, greeting } from "@/lib/emailCopy";
import { customerLanguage } from "@/lib/language";
import { renderEmailCard, emailParagraph } from "@/lib/emailTemplate";
import { escapeHtml } from "@/lib/html";
import { providerHasResponded } from "@/lib/negotiationStatus";
import { providerReplies } from "@/lib/negotiationDocuments";
import { syncSettlementFigures } from "@/lib/settlementFigures";
import { notifyAdmins } from "@/lib/adminNotifications";
import type { AutomationNegotiation } from "@/types/automation-engine";
import type { SupabaseClient } from "@supabase/supabase-js";
import { notifyCustomer } from "@/lib/customerNotifications";

// The real trigger that `/api/dev/advance-case` stood in for.
//
// Until 2026-11-05 the only thing that moved a case to
// `response_received` was a customer clicking "(dev) simulate provider
// response" on their own case — so the status meant nothing. The engine
// reads the provider's actual email, so it is the one thing that knows
// whether a reply came. This translates its answer into the single
// `cases.status` the list view, the admin progress column and the
// customer's Response step all read.
//
// Deliberately the only writer of `response_received`. Two callers, both
// server-side: the per-case negotiation GET (so opening a case reconciles
// it immediately) and the cron (so a case nobody opens still advances).

// Statuses a case may be advanced *from*. Anything at or past the
// response — and anything finished — is left alone: this only ever moves
// a case forward to the point the provider replied, and never rewrites a
// settled, paid or closed case from the engine's view of the negotiation.
const ADVANCEABLE = new Set(["uploaded", "scanning", "analyzed", "letter_sent", "awaiting_response"]);

export const RESPONSE_RECEIVED_EMAIL = {
  subject: "Your provider responded",
  heading: "Your provider responded",
  body: "Good news - your provider has responded to your case. Review the details and next steps from your dashboard.",
};

export type CaseStatusSyncResult =
  | { changed: false; reason: "no_response_yet" | "status_not_advanceable" }
  | { changed: true; from: string; to: "response_received"; emailed: boolean };

/**
 * Moves one case to `response_received` when the engine says the provider
 * has written back. A no-op otherwise, and a no-op on a case already at
 * or past that point — which is what makes it safe to call on every poll
 * and keeps the notification to exactly one send per case.
 */
/**
 * Tells the customer and the team about any provider reply newer than the
 * last one they were told about, then moves the high-water mark.
 *
 * Never throws: like notifyCustomer and notifyAdmins, the thing being
 * announced has already happened, and failing a status sync because a
 * bell could not be rung would be the wrong trade.
 *
 * The mark is advanced with a conditional update on its own previous
 * value, so two concurrent polls that both read the same old mark cannot
 * both announce -- the second matches no row. That is the same guard the
 * status transition uses, applied to the question actually being asked.
 */
/**
 * Writes to the customer to say their provider answered.
 *
 * Lifted out of the status transition on 2026-12-23. It used to sit
 * there and nowhere else, which made it once per case: the second reply
 * from a billing office, and the third, produced an in-app notice and no
 * email at all, because the transition had already happened and returned
 * long before. Reported as "the notifications is not coming in to the
 * client every time a new message comes in from the provider".
 *
 * Returns whether anything was sent. Never throws: the reply has already
 * arrived and is already recorded, and an unreachable mail provider must
 * not fail the sync that recorded it.
 */
async function emailProviderResponded(
  admin: SupabaseClient,
  caseRow: { id: string; user_id: string },
): Promise<boolean> {
  // communication_language, not the display cookie: what the customer
  // chose when they first arrived is what we write to them in, however
  // they have since set the website. See src/lib/language.ts.
  const { data: profile } = await admin
    .from("profiles")
    .select("name, email, communication_language")
    .eq("id", caseRow.user_id)
    .single();
  if (!profile?.email) return false;
  try {
    const copy = emailCopy("responseReceived", customerLanguage(profile));
    await sendEmail({
      to: profile.email,
      subject: copy.subject,
      html: renderEmailCard({
        title: copy.heading,
        heading: copy.heading,
        bodyHtml: emailParagraph(
          `${escapeHtml(greeting(profile.name, customerLanguage(profile)))} ${escapeHtml(copy.body)}`,
        ),
        cta: { text: copy.cta, href: "https://billfixr.com/dashboard/case" },
      }),
    });
    return true;
  } catch (err) {
    // Best effort, exactly as the route this replaces had it: the status
    // change already succeeded and must not be rolled back over an email.
    console.error("Case status email failed for", caseRow.id, err);
    return false;
  }
}

async function announceNewReplies(
  admin: SupabaseClient,
  caseRow: { id: string; user_id: string; last_provider_reply_at?: string | null },
  negotiation: Partial<Pick<AutomationNegotiation, "messages">>,
): Promise<{ announced: number; emailed: boolean }> {
  try {
    // The caller may hand over a negotiation summary with no messages on
    // it at all, which is not the same as one that has none.
    const replies = providerReplies(negotiation.messages ? { messages: negotiation.messages } : null);
    if (replies.length === 0) return { announced: 0, emailed: false };

    // providerReplies sorts newest first.
    const newest = replies[0].receivedAt;
    const newestAt = Date.parse(newest);
    if (!Number.isFinite(newestAt)) return { announced: 0, emailed: false };

    const seenAt = caseRow.last_provider_reply_at ? Date.parse(caseRow.last_provider_reply_at) : null;
    // Strictly newer. Equal means this is the same reply we announced,
    // seen again by another poll.
    if (seenAt !== null && Number.isFinite(seenAt) && newestAt <= seenAt) return { announced: 0, emailed: false };

    const unannounced = replies.filter((r) => {
      const at = Date.parse(r.receivedAt);
      if (!Number.isFinite(at)) return false;
      return seenAt === null || !Number.isFinite(seenAt) ? true : at > seenAt;
    });

    // Claim the mark BEFORE announcing, conditional on the value we read.
    // A poll that loses this race announces nothing, rather than both
    // polls sending and the customer getting it twice.
    const claim = admin.from("cases").update({ last_provider_reply_at: newest }).eq("id", caseRow.id);
    const { data: claimed, error } = await (caseRow.last_provider_reply_at
      ? claim.eq("last_provider_reply_at", caseRow.last_provider_reply_at)
      : claim.is("last_provider_reply_at", null)
    ).select("id");
    if (error) {
      console.error("Could not record the newest provider reply for", caseRow.id, error.message);
      return { announced: 0, emailed: false };
    }
    if (!claimed || claimed.length === 0) return { announced: 0, emailed: false };

    // One notice per reply, not one per batch: two replies that arrive
    // between polls are two things the provider said.
    for (const reply of unannounced) {
      await notifyAdmins(admin, {
        type: "provider_replied",
        message: `A provider replied — case ${caseRow.id.slice(0, 8)}${
          reply.subject ? `: ${reply.subject}` : ""
        }`,
        domain: "negotiation",
      });
      await notifyCustomer(admin, { userId: caseRow.user_id, type: "provider_replied" });
    }

    // One email for the batch, not one per reply. The in-app notices
    // above are the record -- one for each thing the provider said -- and
    // this is the nudge that sends them to read it. Two replies that
    // landed between polls are one trip to the dashboard.
    const emailed = await emailProviderResponded(admin, caseRow);
    return { announced: unannounced.length, emailed };
  } catch (err) {
    console.error("Could not announce provider replies for", caseRow.id, err);
    return { announced: 0, emailed: false };
  }
}

export async function syncCaseFromNegotiation(
  admin: SupabaseClient,
  caseRow: {
    id: string;
    user_id: string;
    status: string;
    savings_found?: number | null;
    adjusted_total?: number | null;
    last_provider_reply_at?: string | null;
  },
  negotiation: Pick<
    AutomationNegotiation,
    "status" | "total_billed" | "original_balance_due" | "settled_amount"
  > &
    Partial<Pick<AutomationNegotiation, "messages">>,
): Promise<CaseStatusSyncResult> {
  // The settlement figures first, and outside every early return below:
  // the success fee is computed from cases.savings_found, so the column
  // has to be right whatever the case's status does. A negotiation with
  // no settlement returns immediately without touching the database --
  // see src/lib/settlementFigures.ts.
  //
  // Deliberately here rather than beside each caller: both of this
  // function's callers need it, and a third would otherwise have to
  // remember.
  try {
    const settlement = await syncSettlementFigures(admin, caseRow, negotiation);
    // Only the first time a settlement figure lands on this case.
    // `adjusted_total` is written by the settlement sync and by an admin
    // uploading a corrected bill, and by nothing else -- so a null one
    // means no settlement has ever been recorded here. Gating on
    // `written` alone would tell the customer again every time a revised
    // settlement moved the figure by a cent.
    if (settlement.written && caseRow.adjusted_total == null) {
      await notifyCustomer(admin, {
        userId: caseRow.user_id,
        type: "settlement_reached",
        amount: settlement.figures.savingsFound,
      });
    }
  } catch (err) {
    // The status sync must still run. A case stuck on "awaiting a reply"
    // when the provider has answered is the more visible failure, and
    // the figures are retried on the next read either way.
    console.error("Could not sync settlement figures for", caseRow.id, err);
  }

  // Every reply is news, and the status transition below is not.
  //
  // This used to live inside that transition, which is deliberately
  // once-per-case -- it is what stops two concurrent polls announcing the
  // same reply twice. But a provider's SECOND reply, and the third,
  // announced nothing: the case was already at `response_received`, the
  // conditional update matched no row, and this function returned before
  // reaching the notification. Reported 2026-12-21: "Notification only
  // came once, for the first response from provider."
  //
  // Polls repeating and replies repeating are different questions. This
  // one is answered by a high-water mark over the replies themselves:
  // cases.last_provider_reply_at holds the newest reply anyone has been
  // told about, so a newer one is owed a notification however many times
  // this runs, and an unchanged one is owed nothing however many polls
  // see it.
  //
  // Deliberately above the `providerHasResponded` gate: a negotiation can
  // carry a new inbound message while its status says something else
  // entirely (settled, held for review), and a reply on a case that is no
  // longer advanceable is still a reply the team needs to see.
  const { announced, emailed: emailedForReply } = await announceNewReplies(admin, caseRow, negotiation);

  if (!providerHasResponded(negotiation.status)) {
    return { changed: false, reason: "no_response_yet" };
  }
  if (!ADVANCEABLE.has(caseRow.status)) {
    return { changed: false, reason: "status_not_advanceable" };
  }

  // Conditional on the status we read, so two concurrent polls cannot
  // both see `awaiting_response` and both send the email. The second
  // update matches no row.
  const { data: updated, error } = await admin
    .from("cases")
    .update({ status: "response_received" })
    .eq("id", caseRow.id)
    .eq("status", caseRow.status)
    .select("id");
  if (error) throw new Error(`Could not advance case ${caseRow.id}: ${error.message}`);
  if (!updated || updated.length === 0) {
    return { changed: false, reason: "status_not_advanceable" };
  }

  // Past the conditional update, so this runs exactly once per case:
  // whichever poll wins the race does the work, every other one matches
  // no row and returns above. That is what makes it safe to tell the team
  // here without them getting the same notice on every poll.
  //
  // A held settlement is the one that matters most. The engine parks it
  // when a finding needs a person, and until somebody opens that case the
  // negotiation cannot finish — there was nothing anywhere that said so.
  // A held settlement is announced here, because it genuinely belongs to
  // the transition: the engine parks a settlement when a finding needs a
  // person, and until somebody opens that case the negotiation cannot
  // finish.
  if (negotiation.status === "HELD_FOR_REVIEW") {
    await notifyAdmins(admin, {
      type: "settlement_held",
      message: `A provider replied and the settlement needs review before we accept — case ${caseRow.id.slice(0, 8)}`,
      domain: "negotiation",
    });
  }

  // "A provider replied" normally comes from announceNewReplies above,
  // which fires for every reply instead of only the one that moved the
  // status. This is the floor under it.
  //
  // That function can only speak if it has a reply to point at, and a
  // caller is free to hand over a negotiation summary carrying no
  // messages. Without this, such a caller would announce nothing at all,
  // and the regression -- no notification rather than one too few --
  // would be worse than the bug being fixed. So when the status says a
  // provider answered and no reply was announceable, the transition still
  // says it once, exactly as it always did.
  if (announced === 0) {
    await notifyAdmins(admin, {
      type: "provider_replied",
      message: `A provider replied — case ${caseRow.id.slice(0, 8)}`,
      domain: "negotiation",
    });
    // Email is a message, not a record: someone who opens the dashboard
    // next week with the mail archived had no way to see that the
    // provider ever answered.
    await notifyCustomer(admin, { userId: caseRow.user_id, type: "provider_replied" });
  }

  // The same floor as the notice above, for the same reason: when a
  // caller hands over a negotiation summary with no messages on it,
  // nothing was announceable and nothing has been emailed, so the
  // transition still writes to them exactly as it always did. When a
  // reply WAS announced, announceNewReplies has already sent it -- doing
  // it again here would be the same mail twice for one reply.
  const emailed = announced > 0 ? emailedForReply : await emailProviderResponded(admin, caseRow);

  return { changed: true, from: caseRow.status, to: "response_received", emailed };
}
