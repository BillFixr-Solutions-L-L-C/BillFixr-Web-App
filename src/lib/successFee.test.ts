import { describe, expect, it } from "vitest";
import { providerReduction, successFeeAmount, successFeePercentage, successFeeSaving } from "./successFee";

// The fee is a share of the reduction, and these tests are about WHICH
// reduction. The web charged on `cases.savings_found` -- what the analysis
// of the original bill predicted -- while the engine knew what the
// provider actually took off. On live cases that was $257.12 predicted
// against a $428.53 balance, so a provider who reissued at $300 (a real
// reduction of $128.53) still had their customer charged 20% of $257.12.

const NEG = { settled_amount: 300, original_balance_due: 428.53, total_billed: 500 };

describe("providerReduction", () => {
  it("measures from what the patient owed, not the gross charge", () => {
    // total_billed is the headline figure and is almost always higher.
    // Measuring from it would inflate every fee.
    expect(providerReduction(NEG)).toBe(128.53);
  });

  it("falls back to the gross charge only when no balance was recorded", () => {
    expect(
      providerReduction({ settled_amount: 300, original_balance_due: null, total_billed: 500 }),
    ).toBe(200);
  });

  it("is null until the provider has named a figure", () => {
    expect(
      providerReduction({ settled_amount: null, original_balance_due: 428.53, total_billed: 500 }),
    ).toBeNull();
  });

  it("is null when nothing was taken off", () => {
    // A provider may reissue the same balance, or a higher one. Neither
    // is something to take a share of.
    expect(
      providerReduction({ settled_amount: 428.53, original_balance_due: 428.53, total_billed: 500 }),
    ).toBeNull();
    expect(
      providerReduction({ settled_amount: 600, original_balance_due: 428.53, total_billed: 500 }),
    ).toBeNull();
  });

  it("is null with no baseline to measure against", () => {
    expect(
      providerReduction({ settled_amount: 100, original_balance_due: 0, total_billed: 0 }),
    ).toBeNull();
  });

  it("treats a cleared balance as the largest reduction", () => {
    expect(
      providerReduction({ settled_amount: 0, original_balance_due: 428.53, total_billed: 500 }),
    ).toBe(428.53);
  });

  it("rounds to the cent", () => {
    expect(
      providerReduction({ settled_amount: 100.005, original_balance_due: 200.004, total_billed: 0 }),
    ).toBe(100);
  });

  it("holds up with no negotiation at all", () => {
    expect(providerReduction(null)).toBeNull();
  });
});

describe("successFeeSaving", () => {
  it("charges on what the provider actually took off", () => {
    expect(successFeeSaving({ savingsFound: 257.12, negotiation: NEG })).toEqual({
      saving: 128.53,
      basis: "provider",
    });
  });

  it("does not use the predicted saving when a negotiation can answer", () => {
    // The whole point. $257.12 was predicted; $128.53 was delivered.
    const got = successFeeSaving({ savingsFound: 257.12, negotiation: NEG });
    expect(got.saving).not.toBe(257.12);
  });

  it("uses the analysis only where there is no negotiation to ask", () => {
    // A legacy or manually handled case. The prediction is the only
    // figure in existence, so it still stands.
    expect(successFeeSaving({ savingsFound: 257.12 })).toEqual({
      saving: 257.12,
      basis: "analysis",
    });
  });

  it("refuses rather than guessing when the engine cannot be read", () => {
    // Falling back here would charge the old, higher figure at exactly
    // the moment we are least able to justify it.
    expect(successFeeSaving({ savingsFound: 257.12, negotiation: null })).toEqual({
      saving: null,
      basis: null,
      reason: "engine_unreachable",
    });
  });

  it("owes nothing while the provider has reduced nothing", () => {
    expect(
      successFeeSaving({
        savingsFound: 257.12,
        negotiation: { settled_amount: null, original_balance_due: 428.53, total_billed: 500 },
      }),
    ).toEqual({ saving: null, basis: null, reason: "no_reduction_yet" });
  });

  it("owes nothing on a case with no analysis and no negotiation", () => {
    for (const savingsFound of [null, undefined, 0, -5]) {
      expect(successFeeSaving({ savingsFound }).saving).toBeNull();
    }
  });

  it("tells the two kinds of absent negotiation apart", () => {
    // `undefined` is "there is none to ask"; `null` is "there is one and
    // we could not read it". Collapsing them would either refuse every
    // legacy case or charge through every outage.
    expect(successFeeSaving({ savingsFound: 100 }).basis).toBe("analysis");
    expect(successFeeSaving({ savingsFound: 100, negotiation: null }).reason).toBe(
      "engine_unreachable",
    );
  });
});

describe("successFeePercentage", () => {
  it("is the rate the negotiation started with, not the current setting", () => {
    expect(successFeePercentage({ completion_fee_rate: 0.2 }, 30)).toBe(20);
    expect(successFeePercentage({ completion_fee_rate: 0.275 }, 30)).toBe(27.5);
    expect(successFeePercentage({ completion_fee_rate: 0 }, 30)).toBe(0);
  });

  it("is the current setting only where the case has no rate of its own", () => {
    expect(successFeePercentage(undefined, 30)).toBe(30);
    expect(successFeePercentage({ completion_fee_rate: null }, 30)).toBe(30);
  });

  it("is unknown when the negotiation could not be read or its rate is nonsense", () => {
    expect(successFeePercentage(null, 30)).toBeNull();
    expect(successFeePercentage({ completion_fee_rate: 20 }, 30)).toBeNull();
    expect(successFeePercentage({ completion_fee_rate: Number.NaN }, 30)).toBeNull();
  });
});

describe("successFeeAmount", () => {
  it("is the configured share of the saving", () => {
    expect(successFeeAmount(128.53, 20)).toBe(25.71);
  });

  it("is never a share of the corrected bill", () => {
    // 20% of the $300 still owed is $60, which is what Figma says and
    // what docs/FEES.md rejected.
    expect(successFeeAmount(128.53, 20)).not.toBe(60);
  });

  it("is never a share of the whole balance", () => {
    // 20% of $428.53 is $85.71 -- what you get by treating an unagreed
    // bill as a total saving.
    expect(successFeeAmount(128.53, 20)).not.toBe(85.71);
  });

  it("rounds to the cent so the screen and the charge agree", () => {
    expect(successFeeAmount(257.12, 20)).toBe(51.42);
    expect(successFeeAmount(0.01, 20)).toBe(0);
  });

  // The engine quotes this fee in the customer's notice. The same table is
  // in services/automation-engine/tests/test_the_fee_quoted_is_the_fee_charged.py;
  // change one and the other must follow.
  it.each([
    [128.53, 20, 25.71],
    [1850.51, 30, 555.15],
    [0.5, 25, 0.13],
    [0.1, 25, 0.03],
    [1500, 20, 300],
    [0.01, 20, 0],
  ])("matches the fee the engine quotes: %d at %d%%", (saving, percentage, fee) => {
    expect(successFeeAmount(saving, percentage)).toBe(fee);
  });
});
