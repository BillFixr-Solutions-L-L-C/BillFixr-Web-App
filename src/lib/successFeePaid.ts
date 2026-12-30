import type { SupabaseClient } from "@supabase/supabase-js";
import { isFullyRefunded } from "@/lib/refundedPayment";

/**
 * Whether the success fee on a case has actually been paid, and kept.
 * One refunded in full does not count.
 *
 * One rule, in one place, because three screens and a file-serving route
 * all need the same answer and had been inferring it three different ways.
 *
 * It is NOT "the case looks finished". `isCaseCompleted()` counts
 * `resolved` as completed, and a case is `resolved` before the fee is
 * charged -- the state machine is resolved -> payment_pending -> paid ->
 * closed. A case can also be `closed` having never owed a fee at all
 * (closed_no_response, closed_disputed). So status answers a different
 * question, and using it as a paywall lets the corrected bill out early.
 *
 * The engine's `completion_paid` is the same fact, recorded by the same
 * webhook, and is preferred where a negotiation is already in hand -- it
 * costs no extra query. This is for the callers that have no negotiation,
 * or must not wake a sleeping engine to serve a file.
 *
 * Reads with whatever client it is given. A user client is enough:
 * `payment_records_select_own_or_admin` lets an owner read their own
 * rows. Pass an admin client only where ownership has already been
 * checked by other means.
 */
export async function isSuccessFeePaid(supabase: SupabaseClient, caseId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("payment_records")
    .select("id, amount, refunded_amount")
    .eq("case_id", caseId)
    .eq("type", "success_fee")
    .eq("status", "paid");
  // A failed read is not a paid fee. The alternative -- treating an error
  // as "probably fine" -- hands over the one document the business is
  // paid for whenever the database hiccups.
  if (error) {
    console.error("Could not establish whether the success fee is paid for case", caseId, error);
    return false;
  }
  return (data ?? []).some((record) => !isFullyRefunded(record));
}
