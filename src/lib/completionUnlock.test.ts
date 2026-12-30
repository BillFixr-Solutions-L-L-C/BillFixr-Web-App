import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const adminMock = createSupabaseMock();
const confirmCompletionPayment = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => adminMock.client }));
vi.mock("@/lib/automation-engine", () => ({
  confirmCompletionPayment: (...a: unknown[]) => confirmCompletionPayment(...a),
}));

const { repairCompletionUnlock } = await import("./completionUnlock");

const PAID = { processor_ref: "pi_123", amount: 46.42, refunded_amount: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  adminMock.reset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("repairCompletionUnlock", () => {
  it("tells the engine when our own books show the fee was paid", async () => {
    adminMock.queueResult("payment_records", { data: [PAID], error: null });

    expect(await repairCompletionUnlock("case-1", "neg-1")).toBe(true);
    expect(confirmCompletionPayment).toHaveBeenCalledWith("neg-1", "pi_123");
  });

  it("refuses when there is no settled payment for the case", async () => {
    // Without this the act of asking for the bill would unlock the bill,
    // which is the paywall gone rather than repaired.
    adminMock.queueResult("payment_records", { data: null, error: null });

    expect(await repairCompletionUnlock("case-1", "neg-1")).toBe(false);
    expect(confirmCompletionPayment).not.toHaveBeenCalled();
  });

  it("refuses a fee that was refunded in full", async () => {
    // Case f627d2dc, 2026-12-30: refunded, and the next request for the
    // bill would have told the engine it was paid for.
    adminMock.queueResult("payment_records", { data: [{ ...PAID, refunded_amount: 46.42 }], error: null });

    expect(await repairCompletionUnlock("case-1", "neg-1")).toBe(false);
    expect(confirmCompletionPayment).not.toHaveBeenCalled();
  });

  it("uses the fee paid again after a refund", async () => {
    adminMock.queueResult("payment_records", {
      data: [{ ...PAID, refunded_amount: 46.42 }, { ...PAID, processor_ref: "pi_456" }],
      error: null,
    });

    expect(await repairCompletionUnlock("case-1", "neg-1")).toBe(true);
    expect(confirmCompletionPayment).toHaveBeenCalledWith("neg-1", "pi_456");
  });

  it("refuses a record with no processor reference", async () => {
    // The reference is what the engine stores as proof on its own row.
    adminMock.queueResult("payment_records", {
      data: [{ ...PAID, processor_ref: null }],
      error: null,
    });

    expect(await repairCompletionUnlock("case-1", "neg-1")).toBe(false);
    expect(confirmCompletionPayment).not.toHaveBeenCalled();
  });

  it("asks only for a settled success fee on this case", async () => {
    // A commitment fee is a different payment and does not unlock the
    // corrected bill, and a pending or failed row is not proof of
    // anything.
    adminMock.queueResult("payment_records", { data: [PAID], error: null });

    await repairCompletionUnlock("case-1", "neg-1");

    const builder = adminMock.from.mock.results[0].value as Record<string, { mock: { calls: unknown[][] } }>;
    expect(builder.eq.mock.calls).toEqual(
      expect.arrayContaining([
        ["case_id", "case-1"],
        ["type", "success_fee"],
        ["status", "paid"],
      ]),
    );
  });

  it("reports failure rather than throwing when the engine is still down", async () => {
    // The engine being unreachable is what caused this in the first
    // place. The caller has a 402 to answer with; a thrown error here
    // would turn it into a 502 and lose the real reason.
    adminMock.queueResult("payment_records", { data: [PAID], error: null });
    confirmCompletionPayment.mockRejectedValue(new Error("asleep"));

    expect(await repairCompletionUnlock("case-1", "neg-1")).toBe(false);
  });
});
