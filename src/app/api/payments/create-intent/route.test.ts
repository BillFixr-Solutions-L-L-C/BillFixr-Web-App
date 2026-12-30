import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const adminMock = createSupabaseMock();
const paymentIntentsCreate = vi.fn();
const paymentIntentsRetrieve = vi.fn();
const paymentIntentsCancel = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => serverMock.client),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => adminMock.client),
}));
vi.mock("@/lib/stripe", () => ({
  stripe: {
    paymentIntents: {
      create: (...args: unknown[]) => paymentIntentsCreate(...args),
      retrieve: (...args: unknown[]) => paymentIntentsRetrieve(...args),
      cancel: (...args: unknown[]) => paymentIntentsCancel(...args),
    },
  },
  COMMITMENT_FEE_CENTS: 500,
  MIN_CHARGE_CENTS: 50,
}));
const getNegotiation = vi.fn();
const isBackendConfigured = vi.fn((..._a: unknown[]) => true);
vi.mock("@/lib/automation-engine", () => ({
  getNegotiation: (...a: unknown[]) => getNegotiation(...a),
}));
vi.mock("@/lib/aiStack", () => ({
  isBackendConfigured: (...a: unknown[]) => isBackendConfigured(...a),
}));

const { POST } = await import("./route");

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/payments/create-intent", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

const USER = { id: "user-1" };
// A bill carrying the details required before it may be scanned.
const READY_BILL = {
  id: "bill-1",
  user_id: USER.id,
  provider_name: "General Hospital",
  provider_email: "billing@hospital.com",
  provider_address: "2 Care Rd",
  provider_support_email: "support@hospital.com",
  provider_phone: "555-0100",
};
const READY_PROFILE = { name: "Jane", address: "1 Main St", client_hospital_number: "45962" };

beforeEach(() => {
  vi.clearAllMocks();
  adminMock.reset();
  serverMock.reset();
  serverMock.getUser.mockResolvedValue({ data: { user: USER } });
  isBackendConfigured.mockReturnValue(true);
});

describe("POST /api/payments/create-intent", () => {
  it("returns 401 when there is no authenticated caller", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    const res = await POST(makeRequest({ type: "commitment_fee", billId: "bill-1" }));
    expect(res.status).toBe(401);
  });

  it("returns 400 for an unrecognized type", async () => {
    const res = await POST(makeRequest({ type: "bogus" }));
    expect(res.status).toBe(400);
  });

  describe("commitment_fee", () => {
    it("returns 400 for a non-string billId", async () => {
      const res = await POST(makeRequest({ type: "commitment_fee", billId: 123 }));
      expect(res.status).toBe(400);
    });

    it("returns 404 when the bill doesn't belong to the caller", async () => {
      serverMock.queueResult("bills", { data: { id: "bill-1", user_id: "someone-else" }, error: null });
      const res = await POST(makeRequest({ type: "commitment_fee", billId: "bill-1" }));
      expect(res.status).toBe(404);
    });

    it("refuses to start payment while the bill is missing required details", async () => {
      serverMock.queueResult("bills", { data: { ...READY_BILL, provider_email: null }, error: null });
      serverMock.queueResult("profiles", { data: READY_PROFILE, error: null });

      const res = await POST(makeRequest({ type: "commitment_fee", billId: "bill-1" }));
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body.missing).toEqual(["Billing Department Email"]);
      expect(paymentIntentsCreate).not.toHaveBeenCalled();
    });

    it("refuses when the customer has no name on file", async () => {
      serverMock.queueResult("bills", { data: READY_BILL, error: null });
      serverMock.queueResult("profiles", { data: { ...READY_PROFILE, name: "" }, error: null });

      const res = await POST(makeRequest({ type: "commitment_fee", billId: "bill-1" }));

      expect(res.status).toBe(409);
      expect((await res.json()).missing).toEqual(["Client Name"]);
    });

    it("refuses when a hospital field is blank", async () => {
      serverMock.queueResult("bills", { data: { ...READY_BILL, provider_phone: null }, error: null });
      serverMock.queueResult("profiles", { data: READY_PROFILE, error: null });

      const res = await POST(makeRequest({ type: "commitment_fee", billId: "bill-1" }));

      expect(res.status).toBe(409);
      expect((await res.json()).missing).toEqual(["Billing Phone Number"]);
    });

    it("creates a new PaymentIntent and payment_records row when none exists", async () => {
      serverMock.queueResult("bills", { data: READY_BILL, error: null });
      serverMock.queueResult("profiles", { data: READY_PROFILE, error: null });
      adminMock.queueResult("payment_records", { data: null, error: null }); // existing check: none
      paymentIntentsCreate.mockResolvedValue({ id: "pi_new", client_secret: "secret_new" });
      adminMock.queueResult("payment_records", { data: null, error: null }); // insert

      const res = await POST(makeRequest({ type: "commitment_fee", billId: "bill-1" }));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ clientSecret: "secret_new", intentId: "pi_new", amount: 5 });
      expect(paymentIntentsCreate).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 500, currency: "usd" }),
        { idempotencyKey: "commitment_fee:bill-1" },
      );
    });

    it("reuses an existing pending intent instead of creating a new one", async () => {
      serverMock.queueResult("bills", { data: READY_BILL, error: null });
      serverMock.queueResult("profiles", { data: READY_PROFILE, error: null });
      adminMock.queueResult("payment_records", { data: [{ id: "rec-1", processor_ref: "pi_existing", status: "pending" }], error: null });
      paymentIntentsRetrieve.mockResolvedValue({ id: "pi_existing", status: "requires_payment_method", client_secret: "secret_existing", amount: 500 });

      const res = await POST(makeRequest({ type: "commitment_fee", billId: "bill-1" }));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ clientSecret: "secret_existing", intentId: "pi_existing", amount: 5 });
      expect(paymentIntentsCreate).not.toHaveBeenCalled();
    });

    describe("one record per payment", () => {
      function ready(records: unknown, intent?: Record<string, unknown>) {
        adminMock.reset();
        serverMock.reset();
        serverMock.queueResult("bills", { data: READY_BILL, error: null });
        serverMock.queueResult("profiles", { data: READY_PROFILE, error: null });
        adminMock.queueResult("payment_records", records as { data: unknown; error: null });
        if (intent) paymentIntentsRetrieve.mockResolvedValue({ id: "pi_1", client_secret: "secret_1", amount: 500, ...intent });
        paymentIntentsCreate.mockResolvedValue({ id: "pi_1", client_secret: "secret_1" });
      }
      const pay = () => POST(makeRequest({ type: "commitment_fee", billId: "bill-1" }));
      const PAYABLE = { clientSecret: "secret_1", intentId: "pi_1", amount: 5 };
      const inserts = () =>
        adminMock.from.mock.results.flatMap((r) => (r.value.insert as ReturnType<typeof vi.fn>).mock.calls);

      it("reopens a declined payment instead of recording it twice", async () => {
        ready(
          { data: [{ id: "rec-1", processor_ref: "pi_1", status: "failed" }], error: null },
          { status: "requires_payment_method" },
        );

        expect(await (await pay()).json()).toEqual(PAYABLE);
        expect(inserts()).toHaveLength(0);
      });

      it("adds nothing when the records could not be read", async () => {
        ready({ data: null, error: { message: "timeout" } });

        expect((await pay()).status).toBe(503);
        expect(paymentIntentsCreate).not.toHaveBeenCalled();
        expect(inserts()).toHaveLength(0);
      });

      it("goes ahead when a simultaneous request recorded the payment first", async () => {
        ready({ data: [], error: null });
        adminMock.queueResult("payment_records", { data: null, error: { message: "duplicate key", code: "23505" } });

        const res = await pay();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(PAYABLE);
      });

      it("still reports any other failure to record it", async () => {
        ready({ data: [], error: null });
        adminMock.queueResult("payment_records", { data: null, error: { message: "disk full", code: "53100" } });

        expect((await pay()).status).toBe(500);
      });
    });

    it("returns alreadyPaid without touching Stripe when the record is already paid", async () => {
      serverMock.queueResult("bills", { data: READY_BILL, error: null });
      serverMock.queueResult("profiles", { data: READY_PROFILE, error: null });
      adminMock.queueResult("payment_records", { data: [{ id: "rec-1", processor_ref: "pi_paid", status: "paid" }], error: null });

      const res = await POST(makeRequest({ type: "commitment_fee", billId: "bill-1" }));

      expect(await res.json()).toEqual({ alreadyPaid: true });
      expect(paymentIntentsRetrieve).not.toHaveBeenCalled();
      expect(paymentIntentsCreate).not.toHaveBeenCalled();
    });
  });

  describe("success_fee", () => {
    it("returns 404 when the case doesn't belong to the caller", async () => {
      serverMock.queueResult("cases", { data: { id: "case-1", user_id: "someone-else" }, error: null });
      const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));
      expect(res.status).toBe(404);
    });

    it("reports no fee owed and inserts nothing when errors_detected is 0", async () => {
      serverMock.queueResult("cases", { data: { id: "case-1", user_id: USER.id, errors_detected: 0, savings_found: null }, error: null });
      const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));
      expect(await res.json()).toEqual({ noFeeOwed: true });
      expect(adminMock.from).not.toHaveBeenCalled();
    });

    it("returns 409 when errors were found but savings_found isn't known yet", async () => {
      serverMock.queueResult("cases", { data: { id: "case-1", user_id: USER.id, errors_detected: 2, savings_found: null }, error: null });
      const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));
      expect(res.status).toBe(409);
    });

    it("computes the net amount (gross minus the paid commitment fee) and creates a real intent", async () => {
      serverMock.queueResult("cases", { data: { id: "case-1", user_id: USER.id, errors_detected: 2, savings_found: 1000 }, error: null });
      adminMock.queueResult("app_settings", { data: { success_fee_percentage: 30 }, error: null });
      adminMock.queueResult("payment_records", { data: { amount: 5 }, error: null }); // commitment fee already paid
      adminMock.queueResult("payment_records", { data: null, error: null }); // existing success_fee record: none
      paymentIntentsCreate.mockResolvedValue({ id: "pi_success", client_secret: "secret_success" });
      adminMock.queueResult("payment_records", { data: null, error: null }); // insert

      const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));
      const body = await res.json();

      // 1000 * 30% = 300, minus the $5 already paid = 295
      expect(body).toEqual({ clientSecret: "secret_success", intentId: "pi_success", amount: 295 });
      expect(paymentIntentsCreate).toHaveBeenCalledWith(expect.objectContaining({ amount: 29500 }), { idempotencyKey: "success_fee:case-1" });
    });

    it("marks the record paid directly and completes the case when the net is below Stripe's minimum charge", async () => {
      serverMock.queueResult("cases", { data: { id: "case-1", user_id: USER.id, errors_detected: 1, savings_found: 1 }, error: null });
      adminMock.queueResult("app_settings", { data: { success_fee_percentage: 30 }, error: null });
      adminMock.queueResult("payment_records", { data: { amount: 5 }, error: null }); // commitment fee paid
      adminMock.queueResult("payment_records", { data: null, error: null }); // existing: none
      adminMock.queueResult("payment_records", { data: null, error: null }); // the direct paid insert
      adminMock.queueResult("cases", { data: null, error: null }); // case status update to paid

      const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

      expect(await res.json()).toEqual({ noFeeOwed: true });
      expect(paymentIntentsCreate).not.toHaveBeenCalled();
      const insertCall = adminMock.from.mock.results[3].value.insert as ReturnType<typeof vi.fn>;
      expect(insertCall).toHaveBeenCalledWith(expect.objectContaining({ status: "paid", processor_ref: null, amount: 0 }));
    });

    it("charges nothing when the configured percentage can't be read", async () => {
      // It used to fall back to 30% here. With the account configured at
      // 20 that is half again over the published price, applied silently
      // to a real card. Charging nothing is recoverable; overcharging is
      // not.
      serverMock.queueResult("cases", { data: { id: "case-1", user_id: USER.id, errors_detected: 2, savings_found: 100 }, error: null });
      adminMock.queueResult("app_settings", { data: null, error: null });

      const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

      expect(res.status).toBe(503);
      expect(paymentIntentsCreate).not.toHaveBeenCalled();
    });

    it("charges nothing when the configured percentage is nonsense", async () => {
      serverMock.queueResult("cases", { data: { id: "case-1", user_id: USER.id, errors_detected: 2, savings_found: 100 }, error: null });
      adminMock.queueResult("app_settings", { data: { success_fee_percentage: null }, error: null });

      const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

      expect(res.status).toBe(503);
      expect(paymentIntentsCreate).not.toHaveBeenCalled();
    });
  });
});
// The fee is a share of the reduction the PROVIDER gave, not the one the
// ANALYSIS predicted. Every case fixture here carries a negotiation_id,
// because every real row does -- the fixtures above do not, so they only
// ever exercised the no-negotiation fallback.
describe("POST /api/payments/create-intent — success_fee on a negotiated case", () => {
  const CASE = {
    id: "case-1",
    user_id: USER.id,
    errors_detected: 4,
    savings_found: 257.12,
    negotiation_id: "neg-1",
  };
  // Measured from a live case: the provider reissued a $428.53 balance at
  // $300, a real reduction of $128.53.
  const NEGOTIATION = { settled_amount: 300, original_balance_due: 428.53, total_billed: 500 };

  function ready(
    caseRow: Record<string, unknown> = CASE,
    negotiation: unknown = NEGOTIATION,
    fees: unknown = null,
    commitment: unknown = { amount: 5 },
  ) {
    serverMock.queueResult("cases", { data: caseRow, error: null });
    getNegotiation.mockResolvedValue(negotiation);
    adminMock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });
    adminMock.queueResult("payment_records", { data: commitment, error: null }); // commitment paid
    adminMock.queueResult("payment_records", { data: fees, error: null }); // success_fee so far
    paymentIntentsCreate.mockResolvedValue({ id: "pi_1", client_secret: "secret_1" });
    adminMock.queueResult("payment_records", { data: null, error: null }); // insert
  }

  it("charges a share of the reduction the provider actually gave", async () => {
    ready();

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    // 20% of $128.53 = $25.71, less the $5 commitment fee already paid.
    expect(await res.json()).toEqual({
      clientSecret: "secret_1",
      intentId: "pi_1",
      amount: 20.71,
    });
    expect(paymentIntentsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 2071 }),
      { idempotencyKey: "success_fee:case-1" },
    );
  });

  it("charges a new saving as a payment of its own after a refund", async () => {
    ready(CASE, NEGOTIATION, [
      { id: "rec-1", processor_ref: "pi_old", status: "paid", amount: 46.42, refunded_amount: 46.42 },
    ]);

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    expect(await res.json()).toMatchObject({ clientSecret: "secret_1", amount: 20.71 });
    // Not the old key: Stripe would answer with the refunded payment.
    expect(paymentIntentsCreate).toHaveBeenCalledWith(expect.anything(), {
      idempotencyKey: "success_fee:case-1:refunded:pi_old",
    });
    // Inserted beside the refunded record, not written over it.
    const last = adminMock.from.mock.results.at(-1)!.value;
    expect(last.insert).toHaveBeenCalledWith(expect.objectContaining({ processor_ref: "pi_1", status: "pending" }));
    expect(last.update).not.toHaveBeenCalled();
  });

  it("does not charge again after only a part refund", async () => {
    ready(CASE, NEGOTIATION, [
      { id: "rec-1", processor_ref: "pi_old", status: "paid", amount: 20.71, refunded_amount: 5 },
    ]);

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    expect(await res.json()).toEqual({ alreadyPaid: true });
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("does not take off a commitment fee that was given back", async () => {
    ready(CASE, NEGOTIATION, null, { amount: 5, refunded_amount: 5 });

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    expect((await res.json()).amount).toBe(25.71);
  });

  it("charges the percentage the case started with after the setting has changed", async () => {
    // The setting is 20 now; this case was started, and quoted, at 10%.
    ready(CASE, { ...NEGOTIATION, completion_fee_rate: 0.1 });

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    // 10% of $128.53 = $12.85, less $5.
    expect((await res.json()).amount).toBe(7.85);
  });

  it("does not charge a share of the predicted saving", async () => {
    // What this route did until 2026-12-24: 20% of $257.12 = $51.42,
    // less $5 = $46.42, whatever the provider had actually done.
    ready();

    await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    const charged = paymentIntentsCreate.mock.calls[0][0].amount;
    expect(charged).not.toBe(4642);
    expect(charged).toBeLessThan(4642);
  });

  it("reads the negotiation named on the case", async () => {
    ready();
    await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));
    expect(getNegotiation).toHaveBeenCalledWith("neg-1");
  });

  it("refuses to charge when the engine cannot be reached", async () => {
    // Falling back to the predicted figure would charge the higher amount
    // exactly when we are least able to justify it.
    ready();
    getNegotiation.mockRejectedValue(new Error("ECONNREFUSED"));

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    expect(res.status).toBe(503);
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("refuses to charge when the engine is not configured", async () => {
    ready();
    isBackendConfigured.mockReturnValue(false);

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    expect(res.status).toBe(503);
    expect(getNegotiation).not.toHaveBeenCalled();
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("owes nothing while the provider has named no figure", async () => {
    ready(CASE, { settled_amount: null, original_balance_due: 428.53, total_billed: 500 });

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    expect(await res.json()).toEqual({ noFeeOwed: true });
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("owes nothing when the reissued bill took nothing off", async () => {
    ready(CASE, { settled_amount: 428.53, original_balance_due: 428.53, total_billed: 500 });

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    expect(await res.json()).toEqual({ noFeeOwed: true });
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("still uses the analysis on a case with no negotiation", async () => {
    // A legacy or manually handled case: the prediction is the only
    // figure there is, and this route must not start refusing those.
    ready({ ...CASE, negotiation_id: null }, NEGOTIATION);

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    // 20% of $257.12 = $51.42, less $5 = $46.42.
    expect(await res.json()).toEqual({
      clientSecret: "secret_1",
      intentId: "pi_1",
      amount: 46.42,
    });
    expect(getNegotiation).not.toHaveBeenCalled();
  });

  it("still charges nothing when no errors were found", async () => {
    // The published promise, ahead of any of this.
    serverMock.queueResult("cases", {
      data: { ...CASE, errors_detected: 0, savings_found: null },
      error: null,
    });

    const res = await POST(makeRequest({ type: "success_fee", caseId: "case-1" }));

    expect(await res.json()).toEqual({ noFeeOwed: true });
    expect(getNegotiation).not.toHaveBeenCalled();
  });
});

// A customer opens the payment screen and leaves; the provider then sends a
// different balance. The payment opened at the old fee used to be handed
// back unchanged, and charged.
describe("POST /api/payments/create-intent — an unpaid success fee that has changed", () => {
  const CASE = { id: "case-1", user_id: USER.id, errors_detected: 4, savings_found: 257.12, negotiation_id: "neg-1" };

  // 20% of $128.53 less $5 is $20.71: what is owed now.
  function reopened(record: Record<string, unknown>, intent: Record<string, unknown>, settled = 300) {
    adminMock.reset();
    serverMock.reset();
    serverMock.queueResult("cases", { data: CASE, error: null });
    getNegotiation.mockResolvedValue({
      settled_amount: settled,
      original_balance_due: 428.53,
      total_billed: 500,
      completion_fee_rate: 0.2,
    });
    adminMock.queueResult("payment_records", { data: { amount: 5 }, error: null }); // commitment fee
    adminMock.queueResult("payment_records", {
      data: [{ id: "rec-1", processor_ref: "pi_old", status: "pending", ...record }],
      error: null,
    });
    paymentIntentsRetrieve.mockResolvedValue({ id: "pi_old", client_secret: "secret_old", ...intent });
    paymentIntentsCancel.mockResolvedValue({ id: "pi_old", status: "canceled" });
    paymentIntentsCreate.mockResolvedValue({ id: "pi_new", client_secret: "secret_new" });
  }
  const pay = () => POST(makeRequest({ type: "success_fee", caseId: "case-1" }));
  // The builder returned by the nth admin .from() call.
  const table = (n: number) => adminMock.from.mock.results[n].value as Record<string, ReturnType<typeof vi.fn>>;

  it("cancels the old payment and opens one for what is owed now", async () => {
    reopened({}, { status: "requires_payment_method", amount: 4642 });

    expect(await (await pay()).json()).toEqual({ clientSecret: "secret_new", intentId: "pi_new", amount: 20.71 });
    expect(paymentIntentsCancel).toHaveBeenCalledWith("pi_old");
    // Not the key the old one was made with: Stripe would refuse it.
    expect(paymentIntentsCreate).toHaveBeenCalledWith(expect.objectContaining({ amount: 2071 }), {
      idempotencyKey: "success_fee:case-1:after:pi_old:2071",
    });
    expect(table(2).update).toHaveBeenCalledWith({ amount: 20.71, status: "pending", processor_ref: "pi_new" });
    expect(table(2).insert).not.toHaveBeenCalled();
  });

  it("keeps the payment when the fee has not changed", async () => {
    reopened({}, { status: "requires_payment_method", amount: 2071 });

    expect(await (await pay()).json()).toEqual({ clientSecret: "secret_old", intentId: "pi_old", amount: 20.71 });
    expect(paymentIntentsCancel).not.toHaveBeenCalled();
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("reopens a declined payment instead of recording it twice", async () => {
    reopened({ status: "failed" }, { status: "requires_payment_method", amount: 2071 });

    expect((await (await pay()).json()).intentId).toBe("pi_old");
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
    expect(table(2).update).toHaveBeenCalledWith({ status: "pending" });
    expect(table(2).insert).not.toHaveBeenCalled();
  });

  it("does not ask for a second payment when the old one went through", async () => {
    reopened({}, { status: "succeeded", amount: 4642 });

    expect(await (await pay()).json()).toEqual({ alreadyPaid: true });
    expect(paymentIntentsCancel).not.toHaveBeenCalled();
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it.each(["processing", "requires_capture"])("opens nothing new while the old one is %s", async (status) => {
    reopened({}, { status, amount: 4642 });

    expect((await pay()).status).toBe(503);
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("opens nothing new when the old one could not be cancelled", async () => {
    // It may have been paid in that moment. Two live payments for one fee
    // is the outcome to avoid.
    reopened({}, { status: "requires_payment_method", amount: 4642 });
    paymentIntentsCancel.mockRejectedValue(new Error("already succeeded"));

    expect((await pay()).status).toBe(503);
    expect(paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("cancels the old payment when nothing more is owed", async () => {
    // $10 off is a $2 fee, already covered by the $5 commitment fee.
    reopened({}, { status: "requires_payment_method", amount: 4642 }, 418.53);

    expect(await (await pay()).json()).toEqual({ noFeeOwed: true });
    expect(paymentIntentsCancel).toHaveBeenCalledWith("pi_old");
    expect(table(2).update).toHaveBeenCalledWith({ amount: 0, status: "paid", processor_ref: null });
  });
});
