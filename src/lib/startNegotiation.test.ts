import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

import { negotiationSummary, startNegotiationForCase } from "@/lib/startNegotiation";
import { AutomationEngineError, AutomationEngineTimeoutError } from "@/lib/automation-engine";

const adminMock = createSupabaseMock();
const auditBill = vi.fn();
const startNegotiation = vi.fn();
const getNegotiation = vi.fn();
// Asked before every start: has the engine already got one for this case?
const findNegotiationForCase = vi.fn();
const isBackendConfigured = vi.fn();

vi.mock("@/lib/automation-engine", async (importOriginal) => ({
  // The real AutomationEngineTimeoutError: the code tells a timeout from
  // a refusal with instanceof, so a stand-in class would pass the test
  // and fail in production.
  ...(await importOriginal<typeof import("@/lib/automation-engine")>()),
  auditBill: (...a: unknown[]) => auditBill(...a),
  startNegotiation: (...a: unknown[]) => startNegotiation(...a),
  // Read back after a successful start, for the letter the engine
  // actually sent. Omitting it here did not fail anything -- the call
  // threw into its own catch and the letter was simply never stored,
  // which is the failure it exists to prevent.
  getNegotiation: (...a: unknown[]) => getNegotiation(...a),
  findNegotiationForCase: (...a: unknown[]) => findNegotiationForCase(...a),
}));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: (...a: unknown[]) => isBackendConfigured(...a) }));

const CASE = { id: "case-1", bill_id: "bill-1", negotiation_id: null };

const AUDIT = {
  settlement_options: { aggressive_offer: 1200, fair_market_offer: 1500, potential_savings: 800 },
};

// A real extraction, in the AI service's shape. The engine reads other
// field names entirely, so a fixture that is not shaped like this cannot
// catch the translation going wrong.
const EXTRACTION = {
  document_type: "hospital_bill",
  patient: { name: "Ada Patient", phone: null, email: null, address: null },
  provider: { name: "Mercy General Hospital", phone: null, email: null, address: null },
  insurer: { name: null, phone: null, email: null, address: null },
  account_number: "ACC-77",
  claim_number: null,
  statement_date: "2026-07-01",
  due_date: null,
  date_of_service_start: "2026-06-18",
  date_of_service_end: null,
  total_charges: { amount: 5000, currency: "USD" },
  insurance_paid: { amount: 0, currency: "USD" },
  adjustments: { amount: 0, currency: "USD" },
  patient_responsibility: { amount: 4500, currency: "USD" },
  line_items: [
    {
      description: "ER visit",
      service_code: "99284",
      service_date: "2026-06-18",
      quantity: 1,
      charge: { amount: 500, currency: "USD" },
      patient_responsibility: { amount: 100, currency: "USD" },
      confidence: 0.8,
    },
  ],
  detected_issues: [],
  missing_fields: [],
  confidence: 0.9,
};

// Stands in for what src/lib/hipaaAuthorization.ts composes and the
// route stores verbatim. Only its presence and its passing-through
// matter here.
const SIGNED_AUTHORIZATION =
  "# DESIGNATION OF AUTHORIZED REPRESENTATIVE & HIPAA RELEASE OF INFORMATION ... Signed: **Jordan Taylor**";

// What bill_extractions.result actually holds — the whole processing
// response, with the extraction nested inside processed_documents. Using
// the bare extraction here instead is what hid the unwrapping bug: the
// fixture agreed with the code and both disagreed with the table.
const STORED = {
  case_id: "case-1",
  processed_documents: [
    {
      document: { document_id: "doc-1", original_filename: "bill.pdf" },
      extraction: EXTRACTION,
      model_used: "openai/gpt-4o-mini",
      warnings: [],
    },
  ],
  analysis: null,
  draft: null,
};

function readyToStart({
  bill = { id: "bill-1", provider_email: "billing@hospital.test", provider_support_email: null } as Record<
    string,
    unknown
  > | null,
  fee = { processor_ref: "pi_1" } as { processor_ref: string | null } | null,
  stored = { result: STORED } as { result: unknown } | null,
  // The patient's signed authorisation. Every letter this sends calls us
  // their authorised representative, so a case without one does not
  // start -- see the hipaa_authorization_missing tests below.
  authorization = {
    patient_dob: "1984-03-02",
    authorization_text: SIGNED_AUTHORIZATION,
  } as { patient_dob: string; authorization_text: string } | null,
  feePercentage = 20 as number | null,
  link = { data: [{ id: "case-1", user_id: "user-1" }], error: null } as {
    data: unknown;
    error: { message: string } | null;
  },
} = {}) {
  isBackendConfigured.mockReturnValue(true);
  adminMock.queueResult("bills", { data: bill, error: null });
  adminMock.queueResult("payment_records", { data: fee, error: null });
  adminMock.queueResult("hipaa_authorizations", { data: authorization, error: null });
  adminMock.queueResult("bill_extractions", { data: stored, error: null });
  adminMock.queueResult("app_settings", {
    data: feePercentage === null ? null : { success_fee_percentage: feePercentage },
    error: null,
  });
  adminMock.queueResult("cases", link);
  auditBill.mockResolvedValue(AUDIT);
  startNegotiation.mockResolvedValue({ id: "neg-1", status: "DISPATCHED" });
}

beforeEach(() => {
  vi.clearAllMocks();
  adminMock.reset();
  // No negotiation for this case yet, unless a test says otherwise.
  findNegotiationForCase.mockResolvedValue(null);
});

describe("startNegotiationForCase", () => {
  it("audits the extracted bill, opens at the aggressive offer, and links the negotiation", async () => {
    readyToStart();

    const result = await startNegotiationForCase(adminMock.client as never, CASE);

    expect(result).toEqual({ started: true, negotiation: { id: "neg-1", status: "DISPATCHED" } });
    // The engine's field names, not the extraction's. Passed through
    // untranslated this audits as a $0 bill with no charges and reports
    // no issues, which is how the mismatch went unnoticed.
    expect(auditBill).toHaveBeenCalledWith({
      provider_name: "Mercy General Hospital",
      patient_name: "Ada Patient",
      account_number: "ACC-77",
      statement_date: "2026-07-01",
      date_of_service: "2026-06-18",
      total_billed: 5000,
      patient_due: 4500,
      is_itemized: true,
      line_items: [
        { line_id: "L1", description: "ER visit", cpt_code: "99284", date: "2026-06-18", quantity: 1, charge_amount: 500 },
      ],
    });
    expect(startNegotiation).toHaveBeenCalledWith(
      expect.objectContaining({
        initialOffer: 1200,
        hospitalEmail: "billing@hospital.test",
        commitmentPaymentRef: "pi_1",
        caseId: "case-1",
        // 20% stored as a percentage, sent as the rate the engine expects.
        completionFeeRate: 0.2,
      }),
    );
  });

  it("reads the extraction out of the stored processing response", async () => {
    // The regression this guards: bill_extractions.result is an
    // AiCaseProcessingResponse, and the start used to cast it straight to
    // an extraction. `line_items.map` on the wrapper throws, so every
    // start failed as "we couldn't start the negotiation".
    readyToStart({ stored: { result: EXTRACTION } });

    const result = await startNegotiationForCase(adminMock.client as never, CASE);

    expect(result).toEqual({ started: false, blocked: "bill_not_read" });
    expect(auditBill).not.toHaveBeenCalled();
  });

  it("refuses a stored response whose document carries no extraction", async () => {
    readyToStart({ stored: { result: { case_id: "case-1", processed_documents: [], analysis: null, draft: null } } });

    expect(await startNegotiationForCase(adminMock.client as never, CASE)).toEqual({
      started: false,
      blocked: "bill_not_read",
    });
  });

  it("records the letter and the provider it went to, not just the negotiation id", async () => {
    readyToStart();

    await startNegotiationForCase(adminMock.client as never, CASE);

    // Located by table rather than by position: this used to take the
    // last builder the mock handed out, which silently stopped being the
    // cases update as soon as anything ran after it.
    const casesCall = adminMock.from.mock.calls.findIndex(([table]) => table === "cases");
    const update = adminMock.from.mock.results[casesCall]!.value.update as ReturnType<typeof vi.fn>;
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        negotiation_id: "neg-1",
        // The engine sends the first letter as part of starting, so the
        // case has moved past scanning and a second manual send must be
        // refused.
        status: "letter_sent",
        provider_email: "billing@hospital.test",
      }),
    );
    expect(update.mock.calls[0][0].letter_sent_at).toEqual(expect.any(String));
  });

  it("does not ask the engine anything when it isn't configured", async () => {
    isBackendConfigured.mockReturnValue(false);

    expect(await startNegotiationForCase(adminMock.client as never, CASE)).toEqual({
      started: false,
      blocked: "engine_unavailable",
    });
    expect(adminMock.from).not.toHaveBeenCalled();
  });

  it("refuses a second negotiation on the same case", async () => {
    // A second start would strand the first along with whatever it had
    // already sent to the provider.
    isBackendConfigured.mockReturnValue(true);

    expect(
      await startNegotiationForCase(adminMock.client as never, { ...CASE, negotiation_id: "neg-existing" }),
    ).toEqual({ started: false, blocked: "already_started" });
    expect(startNegotiation).not.toHaveBeenCalled();
  });

  it("will not write to a provider without a billing email", async () => {
    readyToStart({ bill: { id: "bill-1", provider_email: null } });

    expect(await startNegotiationForCase(adminMock.client as never, CASE)).toEqual({
      started: false,
      blocked: "no_provider_email",
    });
    expect(startNegotiation).not.toHaveBeenCalled();
  });

  it("will not write to a provider before the commitment fee is paid", async () => {
    readyToStart({ fee: null });

    expect(await startNegotiationForCase(adminMock.client as never, CASE)).toEqual({
      started: false,
      blocked: "commitment_fee_unpaid",
    });
    expect(startNegotiation).not.toHaveBeenCalled();
  });

  it("will not write to a provider without the patient's authorisation", async () => {
    // Every letter the engine sends signs off "Authorized Representative
    // on behalf of <patient>". Before 2026-12-23 nothing stood behind
    // that sentence. This is the gate that keeps it true, and it is the
    // engine call -- not the UI step -- that must not happen without one.
    readyToStart({ authorization: null });

    expect(await startNegotiationForCase(adminMock.client as never, CASE)).toEqual({
      started: false,
      blocked: "hipaa_authorization_missing",
    });
    expect(startNegotiation).not.toHaveBeenCalled();
    expect(auditBill).not.toHaveBeenCalled();
  });

  it("treats a revoked authorisation as no authorisation", async () => {
    // Revoked rows are kept as the record of what was authorised while
    // it stood, so the lookup asks for a live one. The query, not the
    // row, is what enforces that.
    readyToStart({ authorization: null });
    await startNegotiationForCase(adminMock.client as never, CASE);
    const builder = adminMock.from.mock.results.find(
      (r) => (r.value as { is?: { mock: { calls: unknown[] } } }).is?.mock.calls.length,
    )!.value as { is: ReturnType<typeof vi.fn> };
    expect(builder.is).toHaveBeenCalledWith("revoked_at", null);
  });

  it("hands the signed authorisation to the engine, which encloses it", async () => {
    readyToStart();
    await startNegotiationForCase(adminMock.client as never, CASE);
    expect(startNegotiation).toHaveBeenCalledWith(
      expect.objectContaining({
        hipaaAuthorization: SIGNED_AUTHORIZATION,
        patientDob: "1984-03-02",
      }),
    );
  });

  it("stops before the engine when the bill has not been read", async () => {
    readyToStart({ stored: null });

    expect(await startNegotiationForCase(adminMock.client as never, CASE)).toEqual({
      started: false,
      blocked: "bill_not_read",
    });
    expect(auditBill).not.toHaveBeenCalled();
  });

  it("lets the engine apply its own fee rate when the setting is missing", async () => {
    readyToStart({ feePercentage: null });

    await startNegotiationForCase(adminMock.client as never, CASE);

    expect(startNegotiation).toHaveBeenCalledWith(expect.objectContaining({ completionFeeRate: undefined }));
  });

  it("falls back to the case id when the paid fee has no processor ref", async () => {
    readyToStart({ fee: { processor_ref: null } });

    await startNegotiationForCase(adminMock.client as never, CASE);

    expect(startNegotiation).toHaveBeenCalledWith(expect.objectContaining({ commitmentPaymentRef: "case-1" }));
  });

  it("reports an engine refusal without linking anything", async () => {
    readyToStart();
    startNegotiation.mockRejectedValue(new Error("engine down"));

    const result = await startNegotiationForCase(adminMock.client as never, CASE);

    expect(result).toMatchObject({ started: false, failed: "engine_refused" });
    // No write at all: bills, payment_records, bill_extractions,
    // app_settings — and not cases.
    expect(adminMock.from).not.toHaveBeenCalledWith("cases");
  });

  it("surfaces the negotiation id when the link is lost, so it is not stranded silently", async () => {
    readyToStart({ link: { data: null, error: { message: "deadlock" } } });

    const result = await startNegotiationForCase(adminMock.client as never, CASE);

    expect(result).toMatchObject({ started: false, failed: "link_lost", negotiationId: "neg-1" });
  });

  it("treats losing the link race as link_lost rather than overwriting the winner", async () => {
    // The update is conditional on negotiation_id still being null, so a
    // second concurrent start matches no row.
    readyToStart({ link: { data: [], error: null } });

    const result = await startNegotiationForCase(adminMock.client as never, CASE);

    expect(result).toMatchObject({ started: false, failed: "link_lost", negotiationId: "neg-1" });
  });
});

describe("negotiationSummary", () => {
  it("counts an already-running negotiation as running", async () => {
    expect(negotiationSummary({ started: false, blocked: "already_started" })).toEqual({
      running: true,
      reason: "already_started",
    });
  });

  it("reports every other block as not running, with the reason", async () => {
    for (const blocked of ["engine_unavailable", "no_provider_email", "commitment_fee_unpaid", "bill_not_read"] as const) {
      expect(negotiationSummary({ started: false, blocked })).toEqual({ running: false, reason: blocked });
    }
  });

  it("never leaks the cause, which can carry an engine response", async () => {
    const summary = negotiationSummary({
      started: false,
      failed: "engine_refused",
      cause: new Error("ENGINE_API_KEY rejected"),
    });

    expect(summary).toEqual({ running: false, reason: "engine_refused" });
  });

  it("reports a started negotiation as running with no reason", async () => {
    expect(negotiationSummary({ started: true, negotiation: { id: "neg-1" } as never })).toEqual({
      running: true,
      reason: null,
    });
  });
});

// The engine writes the first dispute letter and sends it as part of
// starting, so the text is read back here and stored on the case. That
// makes cases.appeal_letter_text the letter the provider actually
// received rather than a second draft nobody sent.
//
// This readback used to live in the scan route, which was the only
// caller that started a negotiation. Since 2026-11-18 the scan stops at
// the analysis and Proceed starts the negotiation, so it belongs with
// the start itself.
describe("the letter the provider received", () => {
  function storedLetter(): string | undefined {
    const calls = adminMock.from.mock.calls
      .map((call, i) => ({ table: call[0], result: adminMock.from.mock.results[i] }))
      .filter((entry) => entry.table === "cases")
      .flatMap((entry) => {
        const builder = entry.result?.value as Record<string, { mock?: { calls: unknown[][] } }>;
        return builder?.update?.mock?.calls ?? [];
      });
    const written = calls.find((args) => "appeal_letter_text" in (args[0] as object));
    return written ? (written[0] as { appeal_letter_text?: string }).appeal_letter_text : undefined;
  }

  it("stores the outbound text the engine sent", async () => {
    readyToStart();
    getNegotiation.mockResolvedValue({
      id: "neg-1",
      messages: [
        { direction: "INBOUND", content_markdown: "not ours" },
        { direction: "OUTBOUND", content_markdown: "Dear Patient Financial Services" },
      ],
    });

    await startNegotiationForCase(adminMock.client as never, CASE);

    expect(storedLetter()).toBe("Dear Patient Financial Services");
  });

  it("still reports the start as successful when the letter cannot be read back", async () => {
    // The letter has already gone. Reporting failure here would tell the
    // customer nothing was sent when something was.
    vi.spyOn(console, "error").mockImplementation(() => {});
    readyToStart();
    getNegotiation.mockRejectedValue(new Error("engine unreachable"));

    const result = await startNegotiationForCase(adminMock.client as never, CASE);

    expect(result).toMatchObject({ started: true });
    expect(storedLetter()).toBeUndefined();
  });
});

// Never two letters about the same bill.
//
// cases.negotiation_id is written AFTER the engine answers, so a start
// that timed out -- or whose response was lost -- leaves a real
// negotiation, with a letter already sent, that this app cannot see.
// Pressing Proceed again then sends the provider a second letter about
// the same bill, which is the one mistake in this flow nobody can take
// back.
describe("a case the engine already has a negotiation for", () => {
  it("adopts it instead of starting another", async () => {
    readyToStart();
    findNegotiationForCase.mockResolvedValue({ id: "neg-existing" });
    getNegotiation.mockResolvedValue({ id: "neg-existing", status: "DISPATCHED", messages: [] });

    const result = await startNegotiationForCase(adminMock.client as never, CASE);

    expect(startNegotiation).not.toHaveBeenCalled();
    // And no second audit either: the bill was already audited to make
    // the letter that went out.
    expect(auditBill).not.toHaveBeenCalled();
    expect(result).toMatchObject({ started: true });
  });

  it("links the one it adopted to the case", async () => {
    readyToStart();
    findNegotiationForCase.mockResolvedValue({ id: "neg-existing" });
    getNegotiation.mockResolvedValue({ id: "neg-existing", status: "DISPATCHED", messages: [] });

    await startNegotiationForCase(adminMock.client as never, CASE);

    const i = adminMock.from.mock.calls.findIndex(([table]) => table === "cases");
    const update = adminMock.from.mock.results[i]!.value.update as ReturnType<typeof vi.fn>;
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ negotiation_id: "neg-existing" }));
  });

  it("asks before it starts, not after", async () => {
    // Asking afterwards would be asking once the second letter had gone.
    readyToStart();

    await startNegotiationForCase(adminMock.client as never, CASE);

    expect(findNegotiationForCase).toHaveBeenCalledWith("case-1");
  });
});

describe("a start that times out", () => {
  it("is reported as a timeout, not a refusal", async () => {
    // Different advice: the engine is waking or busy, and trying again
    // shortly is right -- which it is not for a bill it will not accept.
    readyToStart();
    auditBill.mockRejectedValue(new AutomationEngineTimeoutError("/api/audit", 60_000));

    const result = await startNegotiationForCase(adminMock.client as never, CASE);

    expect(result).toMatchObject({ started: false, failed: "engine_timeout" });
  });

  it("still reports anything else as a refusal", async () => {
    readyToStart();
    auditBill.mockRejectedValue(new Error("the engine said no"));

    const result = await startNegotiationForCase(adminMock.client as never, CASE);

    expect(result).toMatchObject({ started: false, failed: "engine_refused" });
  });
});

describe("customer edits and transient engine retries", () => {
  it("applies customer-saved hospital name, account number, and edited letter before starting", async () => {
    readyToStart({
      bill: {
        id: "bill-1",
        provider_name: "Corrected General Hospital",
        provider_email: "billing@hospital.test",
        provider_support_email: null,
        analysis_result: { accountNumber: "ACCT-EDITED-9", memberName: "Ada Corrected" },
      },
    });

    const result = await startNegotiationForCase(adminMock.client as never, {
      ...CASE,
      appeal_letter_text: "Customer reviewed dispute letter body.",
    });

    expect(result).toMatchObject({ started: true });
    expect(auditBill).toHaveBeenCalledWith(
      expect.objectContaining({
        provider_name: "Corrected General Hospital",
        patient_name: "Ada Corrected",
        account_number: "ACCT-EDITED-9",
      }),
    );
    expect(startNegotiation).toHaveBeenCalledWith(
      expect.objectContaining({
        disputeLetter: "Customer reviewed dispute letter body.",
      }),
    );
  });

  it("retries a transient 503 engine shed before giving up", async () => {
    vi.stubEnv("AUTOMATION_ENGINE_RETRY_DELAY_MS", "0");
    readyToStart();
    auditBill.mockRejectedValueOnce(new AutomationEngineError("busy", 503, "")).mockResolvedValueOnce(AUDIT);

    const result = await startNegotiationForCase(adminMock.client as never, CASE);

    expect(result).toMatchObject({ started: true });
    expect(auditBill).toHaveBeenCalledTimes(2);
  });
});
