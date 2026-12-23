export const COMPLETED_STATUSES = ["resolved", "paid", "closed", "closed_no_errors"] as const;
export const PENDING_REVIEW_STATUSES = ["uploaded", "scanning", "analyzed"] as const;

export function isCaseCompleted(status: string): boolean {
  return (COMPLETED_STATUSES as readonly string[]).includes(status);
}

export function isPendingReview(status: string): boolean {
  return (PENDING_REVIEW_STATUSES as readonly string[]).includes(status);
}

/**
 * The finished statuses that ALSO mean nothing is owed on the case.
 *
 * `resolved` is deliberately absent, and that absence is the whole point
 * of this list existing beside COMPLETED_STATUSES. A case is `resolved`
 * when a reduction has been agreed and BEFORE the success fee is charged
 * -- the machine is resolved -> payment_pending -> paid -> closed. So
 * `isCaseCompleted("resolved")` is true while the customer still owes us
 * the one payment the whole product runs on.
 *
 * `closed` and `closed_no_errors` are here because those endings charge
 * no fee at all: the fee is a share of a reduction and there was none.
 * Their customer emails promise the file outright -- "your full
 * documented record is on your dashboard, yours to download and keep" --
 * so there is nothing left to withhold.
 */
export const NOTHING_OWED_STATUSES = ["paid", "closed", "closed_no_errors"] as const;

/**
 * Whether the case is finished with nothing outstanding.
 *
 * Use this, not `isCaseCompleted`, for anything that decides what a
 * customer may take away: whether a document is watermarked, whether it
 * is served from signed storage rather than through our own marker, and
 * whether the corrected bill is released. `isCaseCompleted` answers a
 * different question -- is this case off the active list -- and using it
 * as a paywall released every document one step early.
 */
export function nothingIsOwed(status: string): boolean {
  return (NOTHING_OWED_STATUSES as readonly string[]).includes(status);
}
