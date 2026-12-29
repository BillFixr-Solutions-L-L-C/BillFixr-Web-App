import type { AutomationNegotiation } from "@/types/automation-engine";

// What the success fee is a share of.
//
// The fee has always been "20% of the reduction" (docs/FEES.md), but the
// two halves of the product disagreed about which reduction, and only one
// of them charged the card:
//
//   - the web screen and the charge route used `cases.savings_found` --
//     the saving the ANALYSIS of the original bill predicted;
//   - the engine computed `completion_fee` from the reduction the provider
//     ACTUALLY gave.
//
// Measured on live cases 2026-12-24: `savings_found` was $257.12 against
// an original balance of $428.53, so the card was charged $51.42 whatever
// the provider did. A provider who reissued that bill at $300 reduced it
// by $128.53, where the correct fee is $25.71 -- the customer would have
// paid a share of a saving they never received. (Confirmed against case
// ca38e385: savings_found $299.97, 20% = $59.99, less the $5 commitment
// fee = the $54.99 actually charged.)
//
// Settled by the user 2026-12-24: charge on the reduction the provider
// actually gave, and fall back to the predicted saving only where there
// is no negotiation to ask. This module is that rule, kept in one place
// so the figure shown to the customer and the figure charged to their
// card come from the same arithmetic. Two opinions about a price is worse
// than none.

/** Where a saving figure came from, or why there isn't one. */
export type SuccessFeeBasis = "provider" | "analysis";

export type SuccessFeeSaving =
  | { saving: number; basis: SuccessFeeBasis; reason?: undefined }
  /**
   * Deliberately not a number. A case with a negotiation whose reduction
   * we cannot establish must not quietly fall back to the predicted
   * saving — that is the overcharge this module exists to stop. The
   * caller refuses rather than guesses, the same way the route already
   * refuses when `success_fee_percentage` is unreadable: a price is not
   * something to estimate.
   */
  | { saving: null; basis: null; reason: "engine_unreachable" | "no_reduction_yet" };

/** What the provider's own figures say was taken off the account. */
export function providerReduction(
  negotiation: Pick<
    AutomationNegotiation,
    "settled_amount" | "original_balance_due" | "total_billed"
  > | null,
): number | null {
  if (!negotiation) return null;
  // `original_balance_due` is what the patient actually owed; total_billed
  // is the gross charge and is only a stand-in where the balance was never
  // recorded. Same order as the engine's own `baseline_due`, so the two
  // cannot disagree about which number the reduction is measured from.
  const baseline = Number(negotiation.original_balance_due ?? negotiation.total_billed ?? 0);
  const settled = negotiation.settled_amount;
  if (settled == null) return null;
  const agreed = Number(settled);
  if (!Number.isFinite(baseline) || !Number.isFinite(agreed)) return null;
  if (baseline <= 0) return null;
  // Not a reduction. A provider is entitled to reissue the same balance,
  // or a higher one; neither is something to take a share of.
  if (agreed >= baseline) return null;
  return Math.round((baseline - agreed) * 100) / 100;
}

/**
 * The saving this case's fee is a share of.
 *
 * `negotiation` is `undefined` when the case has none to read (a legacy or
 * manually handled case) and `null` when it has one the engine could not
 * serve. Those are different answers: the first falls back to the
 * analysis, the second refuses.
 */
export function successFeeSaving(input: {
  savingsFound: number | null | undefined;
  negotiation?: Pick<
    AutomationNegotiation,
    "settled_amount" | "original_balance_due" | "total_billed"
  > | null;
}): SuccessFeeSaving {
  const { savingsFound, negotiation } = input;

  if (negotiation === undefined) {
    // No negotiation to ask, so the analysis is the only figure there is.
    const predicted = Number(savingsFound);
    if (savingsFound == null || !Number.isFinite(predicted) || predicted <= 0) {
      return { saving: null, basis: null, reason: "no_reduction_yet" };
    }
    return { saving: Math.round(predicted * 100) / 100, basis: "analysis" };
  }

  if (negotiation === null) {
    return { saving: null, basis: null, reason: "engine_unreachable" };
  }

  const reduction = providerReduction(negotiation);
  if (reduction == null || reduction <= 0) {
    return { saving: null, basis: null, reason: "no_reduction_yet" };
  }
  return { saving: reduction, basis: "provider" };
}

/**
 * The percentage this case is charged, or null if it cannot be established.
 *
 * A negotiation keeps the percentage it started with. The admin setting
 * applies to new ones only: reading it here for a case already under way
 * would charge a different share than the engine quoted the customer.
 *
 * `negotiation` is `undefined` or `null` with the same meanings as in
 * successFeeSaving: none to ask, and one we could not read.
 */
export function successFeePercentage(
  negotiation: Pick<AutomationNegotiation, "completion_fee_rate"> | null | undefined,
  currentPercentage: number | null,
): number | null {
  if (negotiation === null) return null;
  const rate = negotiation?.completion_fee_rate;
  if (rate == null) return currentPercentage;
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) return null;
  // 0.275 * 100 is 27.500000000000004 in binary floating point.
  return Math.round(rate * 1e6) / 1e4;
}

/** The fee itself, from a saving and the case's percentage. */
export function successFeeAmount(saving: number, percentage: number): number {
  // Rounded to the cent here rather than at the point of charging, so the
  // figure shown to the customer is the figure charged.
  return Math.round(saving * (percentage / 100) * 100) / 100;
}
