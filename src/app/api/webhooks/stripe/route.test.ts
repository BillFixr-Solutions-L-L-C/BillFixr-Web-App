import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const adminMock = createSupabaseMock();
const constructEvent = vi.fn();
const confirmCompletionPayment = vi.fn();
const isBackendConfigured = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => adminMock.client),
}));
vi.mock("@/lib/stripe", () => ({
  stripe: { webhooks: { constructEvent: (...args: unknown[]) => constructEvent(...args) } },
}));
vi.mock("@/lib/automation-engine", () => ({
  confirmCompletionPayment: (...args: unknown[]) => confirmCompletionPayment(...args),
}));
vi.mock("@/lib/aiStack", () => ({
  isBackendConfigured: (...args: unknown[]) => isBackendConfigured(...args),
}));

const { POST } = await import("./route");

function makeRequest(body: string, signature = "valid-sig") {
  return new Request("http://localhost/api/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": signature },
    body,
  });
}

function makeEvent(type: string, object: unknown, id = "evt_1") {
  return { id, type, data: { object } };
}

// The dedupe insert every non-deduped test needs to succeed - queued
// explicitly per test (not in a shared beforeEach) since this mock's
// per-table queues are FIFO and persist across tests in this file; a
// global default queued in beforeEach would double up with any test that
// also queues its own "stripe_events" result for the same table.
function queueDedupeOk() {
  adminMock.queueResult("stripe_events", { data: null, error: null });
}

beforeEach(() => {
  vi.clearAllMocks();
  isBackendConfigured.mockReturnValue(true);
});

/** update() arguments across every builder created for `table`. */
function updatesTo(table: string): unknown[][] {
  return adminMock.from.mock.calls
    .map((call, index) => ({ table: call[0], result: adminMock.from.mock.results[index] }))
    .filter((entry) => entry.table === table)
    .flatMap((entry) => {
      const builder = entry.result?.value as Record<string, { mock?: { calls: unknown[][] } }>;
      return builder?.update?.mock?.calls ?? [];
    });
}

/** insert() arguments across every builder, in call order. */
function insertsMade(): unknown[][] {
  return adminMock.from.mock.results.flatMap((result) => {
    const builder = result?.value as Record<string, { mock?: { calls: unknown[][] } }>;
    return builder?.insert?.mock?.calls ?? [];
  });
}

describe("POST /api/webhooks/stripe", () => {
  it("returns 400 when the signature doesn't verify", async () => {
    constructEvent.mockImplementation(() => {
      throw new Error("bad signature");
    });
    const res = await POST(makeRequest("{}"));
    expect(res.status).toBe(400);
  });

  it("deduplicates an already-processed event without touching payment_records", async () => {
    const event = makeEvent("payment_intent.succeeded", { id: "pi_1" });
    constructEvent.mockReturnValue(event);
    adminMock.queueResult("stripe_events", { data: null, error: { message: "duplicate key", code: "23505" } });

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true, deduped: true });
    expect(adminMock.from).toHaveBeenCalledTimes(1); // only the stripe_events insert
  });

  it("asks Stripe to retry when no matching payment_records row exists yet", async () => {
    queueDedupeOk();
    const event = makeEvent("payment_intent.succeeded", { id: "pi_missing" });
    constructEvent.mockReturnValue(event);
    adminMock.queueResult("payment_records", { data: null, error: null });

    const res = await POST(makeRequest("{}"));

    // The row may simply not have committed yet — accepting the event here
    // would lose a payment permanently, so retry instead.
    expect(res.status).toBe(500);
  });

  it("does not re-write the payment when it is already marked paid", async () => {
    queueDedupeOk();
    const event = makeEvent("payment_intent.succeeded", { id: "pi_1" });
    constructEvent.mockReturnValue(event);
    // Already paid AND already linked: there is genuinely nothing to do.
    adminMock.queueResult("payment_records", { data: { id: "rec-1", type: "commitment_fee", bill_id: "bill-1", case_id: "case-1", status: "paid" }, error: null });
    adminMock.queueResult("cases", { data: { id: "case-1" }, error: null }); // case already exists

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    // stripe_events insert + the lookup + the existing-case check. The
    // payment_records update is skipped, but the case reconciliation still
    // runs — that is what lets a retry finish a half-done run.
    expect(adminMock.from).toHaveBeenCalledTimes(3);
  });

  it("links a case that exists but was never linked to the payment", async () => {
    // Exactly the state the old ordering left behind: paid, case created,
    // case_id still null — so GET /api/payments/status reported paid with
    // no case id and the client had nothing to start the analysis with.
    queueDedupeOk();
    constructEvent.mockReturnValue(makeEvent("payment_intent.succeeded", { id: "pi_1" }));
    adminMock.queueResult("payment_records", { data: { id: "rec-1", type: "commitment_fee", bill_id: "bill-1", case_id: null, status: "paid" }, error: null });
    adminMock.queueResult("cases", { data: { id: "case-1" }, error: null });
    adminMock.queueResult("payment_records", { data: null, error: null }); // the link

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    expect(updatesTo("payment_records")).toEqual([[{ case_id: "case-1" }]]);
  });

  it("still creates the case when a retry finds the payment already paid", async () => {
    queueDedupeOk();
    const event = makeEvent("payment_intent.succeeded", { id: "pi_1" });
    constructEvent.mockReturnValue(event);
    // Exactly the state left behind by a run that died after marking the
    // payment paid but before creating the case.
    adminMock.queueResult("payment_records", { data: { id: "rec-1", type: "commitment_fee", bill_id: "bill-1", status: "paid" }, error: null });
    adminMock.queueResult("cases", { data: null, error: null }); // no case yet
    adminMock.queueResult("bills", { data: { user_id: "user-1" }, error: null });
    adminMock.queueResult("cases", { data: { id: "case-9" }, error: null }); // insert
    adminMock.queueResult("payment_records", { data: null, error: null }); // link case_id

    const res = await POST(makeRequest("{}"));

    expect(res.status).toBe(200);
    // Calls in order: stripe_events, payment_records(lookup, already paid
    // so no update), cases(check existing), bills(get user),
    // cases(insert) <- index 4
    const caseInsert = adminMock.from.mock.results[4].value.insert as ReturnType<typeof vi.fn>;
    expect(caseInsert).toHaveBeenCalledWith({ bill_id: "bill-1", user_id: "user-1", status: "scanning" });
  });

  it("marks the record paid and creates a case for a commitment_fee success", async () => {
    queueDedupeOk();
    const event = makeEvent("payment_intent.succeeded", { id: "pi_1" });
    constructEvent.mockReturnValue(event);
    adminMock.queueResult("payment_records", { data: { id: "rec-1", type: "commitment_fee", bill_id: "bill-1", status: "pending" }, error: null }); // lookup
    adminMock.queueResult("cases", { data: null, error: null }); // no existing case
    adminMock.queueResult("bills", { data: { user_id: "user-1" }, error: null });
    adminMock.queueResult("cases", { data: { id: "case-new" }, error: null }); // insert
    adminMock.queueResult("payment_records", { data: null, error: null }); // link case_id
    adminMock.queueResult("payment_records", { data: null, error: null }); // status update to paid

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    expect(insertsMade()).toContainEqual([{ bill_id: "bill-1", user_id: "user-1", status: "scanning" }]);
  });

  it("creates and links the case BEFORE marking the payment paid", async () => {
    // The ordering is the fix. GET /api/payments/status reads `status` and
    // `case_id` off this one row, and the dashboard moves on the instant it
    // sees `paid` — so `paid` must not be visible until the case exists
    // and is linked. Written the other way round, two real paid cases were
    // stranded at `scanning` with no analysis on 2026-11-10/11.
    queueDedupeOk();
    constructEvent.mockReturnValue(makeEvent("payment_intent.succeeded", { id: "pi_1" }));
    adminMock.queueResult("payment_records", { data: { id: "rec-1", type: "commitment_fee", bill_id: "bill-1", status: "pending" }, error: null });
    adminMock.queueResult("cases", { data: null, error: null });
    adminMock.queueResult("bills", { data: { user_id: "user-1" }, error: null });
    adminMock.queueResult("cases", { data: { id: "case-new" }, error: null });
    adminMock.queueResult("payment_records", { data: null, error: null });
    adminMock.queueResult("payment_records", { data: null, error: null });

    await POST(makeRequest("{}"));

    const updates = updatesTo("payment_records");
    const linkIndex = updates.findIndex((args) => (args[0] as Record<string, unknown>)?.case_id === "case-new");
    const paidIndex = updates.findIndex((args) => (args[0] as Record<string, unknown>)?.status === "paid");
    expect(linkIndex).toBeGreaterThanOrEqual(0);
    expect(paidIndex).toBeGreaterThanOrEqual(0);
    expect(linkIndex).toBeLessThan(paidIndex);
  });

  it("does not create a second case if one already exists for the bill", async () => {
    queueDedupeOk();
    const event = makeEvent("payment_intent.succeeded", { id: "pi_1" });
    constructEvent.mockReturnValue(event);
    adminMock.queueResult("payment_records", { data: { id: "rec-1", type: "commitment_fee", bill_id: "bill-1", case_id: "existing-case", status: "pending" }, error: null });
    adminMock.queueResult("cases", { data: { id: "existing-case" }, error: null }); // already exists
    adminMock.queueResult("payment_records", { data: null, error: null }); // status update

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    // Only the stripe_events dedupe insert — no second case.
    expect(insertsMade()).toHaveLength(1);
  });

  it("completes the case for a success_fee success", async () => {
    queueDedupeOk();
    const event = makeEvent("payment_intent.succeeded", { id: "pi_2" });
    constructEvent.mockReturnValue(event);
    adminMock.queueResult("payment_records", { data: { id: "rec-2", type: "success_fee", case_id: "case-1", status: "pending" }, error: null });
    adminMock.queueResult("payment_records", { data: null, error: null }); // status update to paid
    adminMock.queueResult("cases", { data: null, error: null }); // case status update to paid

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    // stripe_events, payment_records(lookup), payment_records(update), cases(update) <- index 3
    const caseUpdate = adminMock.from.mock.results[3].value.update as ReturnType<typeof vi.fn>;
    expect(caseUpdate).toHaveBeenCalledWith({ status: "paid" });
  });

  it("unlocks the engine's revised bill when the paid case has a negotiation", async () => {
    // The success fee IS the engine's completion fee. Without this the
    // client has paid and the bill they paid for stays locked.
    queueDedupeOk();
    constructEvent.mockReturnValue(makeEvent("payment_intent.succeeded", { id: "pi_2" }));
    adminMock.queueResult("payment_records", { data: { id: "rec-2", type: "success_fee", case_id: "case-1", status: "pending" }, error: null });
    adminMock.queueResult("payment_records", { data: null, error: null });
    adminMock.queueResult("cases", { data: { negotiation_id: "neg-1" }, error: null });
    confirmCompletionPayment.mockResolvedValue({ id: "neg-1", completion_paid: true });

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    expect(confirmCompletionPayment).toHaveBeenCalledWith("neg-1", "pi_2");
  });

  it("leaves the case alone when the fee has since been refunded", async () => {
    queueDedupeOk();
    constructEvent.mockReturnValue(makeEvent("payment_intent.succeeded", { id: "pi_2" }));
    adminMock.queueResult("payment_records", {
      data: { id: "rec-2", type: "success_fee", case_id: "case-1", status: "paid", amount: 46.42, refunded_amount: 46.42 },
      error: null,
    });

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    expect(adminMock.from.mock.calls.map(([table]) => table)).not.toContain("cases");
    expect(confirmCompletionPayment).not.toHaveBeenCalled();
  });

  it("does not call the engine for a case that has no negotiation", async () => {
    // Most cases predate the engine, and it may not even be deployed.
    queueDedupeOk();
    constructEvent.mockReturnValue(makeEvent("payment_intent.succeeded", { id: "pi_2" }));
    adminMock.queueResult("payment_records", { data: { id: "rec-2", type: "success_fee", case_id: "case-1", status: "pending" }, error: null });
    adminMock.queueResult("payment_records", { data: null, error: null });
    adminMock.queueResult("cases", { data: { negotiation_id: null }, error: null });

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    expect(confirmCompletionPayment).not.toHaveBeenCalled();
  });

  it("accepts the payment but shouts when the engine is not configured at all", async () => {
    // Stripe resending the event cannot conjure a base URL, so retrying
    // forever is the wrong answer — unlike an engine that is deployed and
    // merely refusing. The log has to carry everything needed to replay
    // the unlock by hand.
    queueDedupeOk();
    constructEvent.mockReturnValue(makeEvent("payment_intent.succeeded", { id: "pi_2" }));
    adminMock.queueResult("payment_records", { data: { id: "rec-2", type: "success_fee", case_id: "case-1", status: "pending" }, error: null });
    adminMock.queueResult("payment_records", { data: null, error: null });
    adminMock.queueResult("cases", { data: { negotiation_id: "neg-1" }, error: null });
    isBackendConfigured.mockReturnValue(false);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(makeRequest("{}"));

    expect(res.status).toBe(200);
    expect(confirmCompletionPayment).not.toHaveBeenCalled();
    const line = logged.mock.calls[0].join(" ");
    expect(line).toContain("neg-1");
    expect(line).toContain("case-1");
    expect(line).toContain("pi_2");
  });

  it("asks Stripe to retry when the engine will not confirm the payment", async () => {
    // A 200 here would end the retry window with the bill still locked,
    // which is the one outcome nothing else in the system recovers from.
    queueDedupeOk();
    constructEvent.mockReturnValue(makeEvent("payment_intent.succeeded", { id: "pi_2" }));
    adminMock.queueResult("payment_records", { data: { id: "rec-2", type: "success_fee", case_id: "case-1", status: "pending" }, error: null });
    adminMock.queueResult("payment_records", { data: null, error: null });
    adminMock.queueResult("cases", { data: { negotiation_id: "neg-1" }, error: null });
    adminMock.queueResult("stripe_events", { data: null, error: null }); // claim released
    confirmCompletionPayment.mockRejectedValue(new Error("engine down"));

    const res = await POST(makeRequest("{}"));

    expect(res.status).toBe(500);
  });

  it("marks the record failed on payment_intent.payment_failed", async () => {
    queueDedupeOk();
    const event = makeEvent("payment_intent.payment_failed", { id: "pi_3" });
    constructEvent.mockReturnValue(event);
    adminMock.queueResult("payment_records", { data: null, error: null });

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    // stripe_events, payment_records(update) <- index 1
    const update = adminMock.from.mock.results[1].value.update as ReturnType<typeof vi.fn>;
    expect(update).toHaveBeenCalledWith({ status: "failed" });
  });

  it("is a no-op for an unrelated event type", async () => {
    queueDedupeOk();
    const event = makeEvent("customer.created", { id: "cus_1" });
    constructEvent.mockReturnValue(event);

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    expect(adminMock.from).toHaveBeenCalledTimes(1); // only the dedupe insert
  });

  it("records the cumulative refunded amount on charge.refunded", async () => {
    queueDedupeOk();
    const event = makeEvent("charge.refunded", { payment_intent: "pi_1", amount_refunded: 3000 });
    constructEvent.mockReturnValue(event);
    adminMock.queueResult("payment_records", { data: null, error: null });

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    // stripe_events, payment_records(update) <- index 1
    const update = adminMock.from.mock.results[1].value.update as ReturnType<typeof vi.fn>;
    expect(update).toHaveBeenCalledWith({ refunded_amount: 30 });
  });

  it("is a no-op for charge.refunded with no string payment_intent", async () => {
    queueDedupeOk();
    const event = makeEvent("charge.refunded", { payment_intent: null, amount_refunded: 3000 });
    constructEvent.mockReturnValue(event);

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    expect(adminMock.from).toHaveBeenCalledTimes(1); // only the dedupe insert
  });

  it("upserts a dispute row keyed on the matching payment_records row", async () => {
    queueDedupeOk();
    const event = makeEvent("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      amount: 500,
      reason: "fraudulent",
      status: "needs_response",
    });
    constructEvent.mockReturnValue(event);
    adminMock.queueResult("payment_records", { data: { id: "rec-1" }, error: null });
    adminMock.queueResult("payment_disputes", { data: null, error: null });

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    // stripe_events, payment_records(lookup), payment_disputes(upsert) <- index 2
    const upsert = adminMock.from.mock.results[2].value.upsert as ReturnType<typeof vi.fn>;
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_record_id: "rec-1",
        stripe_dispute_id: "dp_1",
        amount: 5,
        reason: "fraudulent",
        status: "needs_response",
      }),
      { onConflict: "stripe_dispute_id" },
    );
  });

  it("logs and does nothing for a dispute with no matching payment_records row", async () => {
    queueDedupeOk();
    const event = makeEvent("charge.dispute.updated", {
      id: "dp_2",
      payment_intent: "pi_missing",
      amount: 500,
      reason: "fraudulent",
      status: "under_review",
    });
    constructEvent.mockReturnValue(event);
    adminMock.queueResult("payment_records", { data: null, error: null });

    const res = await POST(makeRequest("{}"));

    expect(await res.json()).toEqual({ ok: true });
    expect(adminMock.from).toHaveBeenCalledTimes(2); // stripe_events, payment_records lookup only
  });

  it("releases the claim and asks Stripe to retry when the handler throws", async () => {
    queueDedupeOk();
    const event = makeEvent("payment_intent.succeeded", { id: "pi_err" });
    constructEvent.mockReturnValue(event);
    // First from() call is the dedupe insert (outside the try/catch, must
    // succeed normally); the second is handleSucceeded's own lookup,
    // which this makes throw to exercise the try/catch around it.
    let call = 0;
    const originalFrom = adminMock.from.getMockImplementation()!;
    adminMock.from.mockImplementation((table: string) => {
      call += 1;
      if (call === 2) throw new Error("lookup boom");
      return originalFrom(table);
    });

    const res = await POST(makeRequest("{}"));

    // 500 so Stripe retries, and the claim is released so the retry is not
    // swallowed by the dedupe check.
    expect(res.status).toBe(500);
    // Call 1 claimed the event, call 2 threw; call 3 is the catch removing
    // the claim so the retry isn't swallowed by the dedupe check.
    const claimDelete = adminMock.from.mock.results[2].value.delete as ReturnType<typeof vi.fn>;
    expect(claimDelete).toHaveBeenCalled();
  });
});
