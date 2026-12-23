import { createAdminClient } from "@/lib/supabase/admin";
import { confirmCompletionPayment } from "@/lib/automation-engine";

// Telling the engine a completion fee was paid, after the fact.
//
// The Stripe webhook already does this the moment the payment succeeds
// (`unlockRevisedBill`). That call is one HTTP request to a service on
// Render's free plan, which sleeps, cold-starts, and is redeploying
// whenever we ship -- so it can fail, and when it does the customer has
// paid and the document they paid for stays locked with nothing left in
// the system that would ever unlock it.
//
// That is not hypothetical. Case ca38e385 paid its success fee on
// 2026-12-23 at 14:37 UTC, while the engine was mid-deploy; the payment
// recorded, the case went to `paid`, and the engine still had
// completion_paid = false hours later. Reported as "the new bill
// received, and payment made but still can't view the new bill".
//
// So the PDF route repairs it when it sees the gate: if our own books say
// this case paid, the engine is told again. Our payment_records row is
// the proof -- never the case status alone, which an admin can set by
// hand, and never the caller's say-so.

/**
 * Tells the engine the completion fee is paid, but only where we hold a
 * settled success-fee payment for the case.
 *
 * Returns true when the engine was told, meaning the caller should retry
 * whatever the gate refused. False means we have no proof of payment and
 * the 402 was the right answer.
 */
export async function repairCompletionUnlock(caseId: string, negotiationId: string): Promise<boolean> {
  const admin = createAdminClient();
  const { data: payment } = await admin
    .from("payment_records")
    .select("processor_ref, status, type")
    .eq("case_id", caseId)
    .eq("type", "success_fee")
    .eq("status", "paid")
    // Oldest first: the one that actually unlocked the case is the first
    // that settled, and a later duplicate should not overwrite its
    // reference on the engine's record.
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (!payment?.processor_ref) return false;

  try {
    await confirmCompletionPayment(negotiationId, payment.processor_ref as string);
  } catch (err) {
    // The engine is the thing that was unreachable in the first place.
    // Report the refusal we already had rather than a second failure.
    console.error(
      "Could not re-confirm the completion payment for case",
      caseId,
      "negotiation",
      negotiationId,
      err,
    );
    return false;
  }

  console.warn(
    "Re-confirmed the completion payment for case",
    caseId,
    "- the engine had not recorded it, so the corrected bill was locked after payment",
  );
  return true;
}
