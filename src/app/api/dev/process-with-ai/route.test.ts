import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const adminMock = createSupabaseMock();
const getAiServiceConfig = vi.fn();
const processCase = vi.fn();
const startNegotiationForCase = vi.fn();
const auditBill = vi.fn();
const getNegotiation = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => serverMock.client),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => adminMock.client),
}));
// AiServiceTimeoutError comes from the real module: the route does an
// `instanceof` check on it, and a stub class would make that check pass
// here while failing in production.
vi.mock("@/lib/ai-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai-service")>()),
  getAiServiceConfig: (...args: unknown[]) => getAiServiceConfig(...args),
  processCase: (...args: unknown[]) => processCase(...args),
}));
// The start itself is covered in src/lib/startNegotiation.test.ts; what
// matters here is that the scan asks for one and reports the answer.
vi.mock("@/lib/automation-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automation-engine")>()),
  auditBill: (...args: unknown[]) => auditBill(...args),
  getNegotiation: (...args: unknown[]) => getNegotiation(...args),
  // A re-scan re-reads the document through the engine. It used to delete
  // the stored reading and fall through to the ai-service instead.
  extractBill: (...args: unknown[]) => extractBill(...args),
}));
const extractBill = vi.fn();
const getDomainAccess = vi.fn();
vi.mock("@/lib/domainAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domainAccess")>()),
  getDomainAccess: (...args: unknown[]) => getDomainAccess(...args),
}));
vi.mock("@/lib/startNegotiation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/startNegotiation")>()),
  startNegotiationForCase: (...args: unknown[]) => startNegotiationForCase(...args),
}));

const { POST } = await import("./route");

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/dev/process-with-ai", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

const USER = { id: "user-1" };
const BILL: {
  id: string;
  filename: string;
  storage_url: string | null;
  analysis_result: unknown;
  provider_name?: string | null;
  provider_email?: string | null;
  provider_phone?: string | null;
  provider_address?: string | null;
  service_date?: string | null;
  statement_date?: string | null;
} = {
  id: "bill-1",
  filename: "bill.pdf",
  storage_url: "user-1/bill.pdf",
  analysis_result: null,
};

const AI_RESPONSE = {
  case_id: "case-1",
  processed_documents: [
    {
      document: { document_id: "doc-1", original_filename: "bill.pdf" },
      extraction: {
        document_type: "hospital_bill",
        patient: { name: "Jordan Taylor", phone: null, email: null, address: null },
        provider: { name: "North Valley Hospital", phone: null, email: null, address: null },
        insurer: { name: null, phone: null, email: null, address: null },
        account_number: "ABC123",
        claim_number: null,
        statement_date: "2026-08-01",
        due_date: "2026-08-31",
        date_of_service_start: "2026-07-18",
        date_of_service_end: null,
        total_charges: { amount: 1000, currency: "USD" },
        insurance_paid: { amount: 500, currency: "USD" },
        adjustments: { amount: 0, currency: "USD" },
        patient_responsibility: { amount: 500, currency: "USD" },
        line_items: [],
        detected_issues: [],
        missing_fields: [],
        confidence: 0.5,
      },
      model_used: null,
      warnings: [],
    },
  ],
  analysis: {
    case_id: "case-1",
    document_count: 1,
    document_types: ["hospital_bill"],
    needs_human_review: true,
    confidence_score: 0.5,
    summary: "Found one issue.",
    financial_summary: {
      total_charges: { amount: 1000, currency: "USD" },
      insurance_paid: { amount: 500, currency: "USD" },
      adjustments: { amount: 0, currency: "USD" },
      patient_responsibility: { amount: 500, currency: "USD" },
      outstanding_balance: { amount: 500, currency: "USD" },
      document_count_with_amounts: 1,
    },
    issues: [{ category: "missing_adjustments", severity: "warning", summary: "No adjustments applied.", evidence: [] }],
    savings_opportunities: [
      { category: "missing_adjustments", title: "t", rationale: "r", estimated_savings: { amount: 100, currency: "USD" }, confidence: 0.5, evidence: [] },
    ],
    recommended_action: { action_type: "request_corrected_statement", title: "t", rationale: "r", required_documents: [], automation_ready: false },
  },
  draft: { subject: "s", recipient_type: "provider", body: "Dear Billing Manager...", tone: "professional", send_channel: "email" },
};

beforeEach(() => {
  vi.clearAllMocks();
  // Queued results are per table and survive vi.clearAllMocks(), so a
  // test that leaves one unconsumed hands it to the next one. That makes
  // every test downstream depend on the order of the ones above it --
  // which is how adding two tests in the middle of this file turned six
  // unrelated ones red.
  serverMock.reset();
  adminMock.reset();
  getAiServiceConfig.mockReturnValue({ baseUrl: "http://localhost:8000" });
  startNegotiationForCase.mockResolvedValue({ started: true, negotiation: { id: "neg-1" } });
  getNegotiation.mockResolvedValue({ id: "neg-1", messages: [] });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

function queueCaseRow(overrides: Partial<typeof BILL> = {}, caseOverrides: Record<string, unknown> = {}) {
  serverMock.queueResult("cases", {
    data: { id: "case-1", user_id: USER.id, bill_id: "bill-1", bills: { ...BILL, ...overrides }, ...caseOverrides },
    error: null,
  });
}

describe("POST /api/dev/process-with-ai", () => {
  it("rejects a non-string caseId", async () => {
    const res = await POST(makeRequest({ caseId: 123 }));
    expect(res.status).toBe(400);
  });

  it("returns 503 when the AI service isn't configured", async () => {
    // Checked after the case is loaded, so a more specific refusal (e.g.
    // an already-spent re-scan) isn't masked by our own misconfiguration.
    getAiServiceConfig.mockReturnValue(null);
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow();

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(503);
  });

  it("returns 401 when there is no authenticated user", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    const res = await POST(makeRequest({ caseId: "case-1" }));
    expect(res.status).toBe(401);
  });

  it("returns 404 when the case doesn't belong to the caller", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { id: "case-1", user_id: "someone-else", bills: BILL }, error: null });
    const res = await POST(makeRequest({ caseId: "case-1" }));
    expect(res.status).toBe(404);
  });

  it("returns 404 when the case has no bill attached", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { id: "case-1", user_id: USER.id, bills: null }, error: null });
    const res = await POST(makeRequest({ caseId: "case-1" }));
    expect(res.status).toBe(404);
  });

  it("returns 400 when the bill has no stored file", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow({ storage_url: null });
    const res = await POST(makeRequest({ caseId: "case-1" }));
    expect(res.status).toBe(400);
  });

  it("is idempotent: returns ok without calling the AI service when already analyzed", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow({ analysis_result: { analysisSummary: "already done" } });

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, alreadyProcessed: true });
    expect(processCase).not.toHaveBeenCalled();
  });

  it("returns 500 when the stored file can't be downloaded", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow();
    adminMock.storageDownload.mockResolvedValue({ data: null, error: { message: "not found" } });

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(500);
  });

  it("returns 502 when the AI service call fails", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow();
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    processCase.mockRejectedValue(new Error("connection refused"));

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(502);
    expect((await res.json()).stage).toBe("ai_processing");
  });

  it("separates a timeout from a refusal", async () => {
    // Six cases sit at `scanning` in production and nothing records why.
    // These two failures want different responses -- "try again" is right
    // for a timeout and wrong for a service that answered with an error --
    // and until now both arrived as the same 502 with the same sentence.
    const { AiServiceTimeoutError } = await import("@/lib/ai-service");
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow();
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    processCase.mockRejectedValue(new AiServiceTimeoutError("/v1/cases/process", 240_000));

    const res = await POST(makeRequest({ caseId: "case-1" }));
    const body = await res.json();

    expect(res.status).toBe(504);
    expect(body.stage).toBe("ai_timeout");
    // The label is fixed text. The upstream message is not echoed, because
    // it can carry connection details.
    expect(JSON.stringify(body)).not.toContain("/v1/cases/process");
  });

  const READING = {
    provider_name: "Matthew Walker Comprehensive Health Center",
    patient_due: 428.53,
    line_items: [{ description: "PREV VISIT, EST, AGE 40-64", amount: 306.5 }],
  };

  it("re-scans by reading the document again through the engine", async () => {
    // Not the ai-service. The engine is what produces a reading with CPT
    // codes on it, and it is the only thing that writes engine_result --
    // so a re-scan that went to the ai-service could never restore what
    // it had just deleted.
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow({ analysis_result: { already: "there" } });
    adminMock.queueResult("bill_extractions", { data: { engine_result: READING }, error: null });
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    extractBill.mockResolvedValue({ ...READING, patient_due: 400 });
    auditBill.mockResolvedValue({
      issues: [],
      risk_level: "Low",
      total_billed: 428.53,
      patient_due: 428.53,
      settlement_options: { aggressive_offer: 100, fair_market_offer: 150, potential_savings: 0 },
    });
    adminMock.queueResult("bills", { data: null, error: null });
    adminMock.queueResult("cases", { data: null, error: null });

    const res = await POST(makeRequest({ caseId: "case-1", force: true }));

    expect(res.status).toBe(200);
    expect(extractBill).toHaveBeenCalled();
    expect(processCase).not.toHaveBeenCalled();
  });

  it("keeps the stored reading when the re-read fails", async () => {
    // The bug a real run found on 2026-11-22. This used to DELETE the
    // stored reading first and then re-read; when the re-read failed the
    // case was left with no reading at all, and Proceed answered "This
    // bill hasn't been read yet" with no way back.
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow({ analysis_result: { already: "there" } });
    adminMock.queueResult("bill_extractions", { data: { engine_result: READING }, error: null });
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    extractBill.mockRejectedValue(new Error("engine unreachable"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(makeRequest({ caseId: "case-1", force: true }));

    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/previous reading is unchanged/i);

    // Nothing was deleted, and nothing was written over it.
    const wrote = adminMock.from.mock.calls
      .map((call, i) => ({ table: call[0], result: adminMock.from.mock.results[i] }))
      .filter((e) => e.table === "bill_extractions")
      .flatMap((e) => {
        const builder = e.result?.value as Record<string, { mock?: { calls: unknown[][] } }>;
        return [...(builder?.delete?.mock?.calls ?? []), ...(builder?.upsert?.mock?.calls ?? [])];
      });
    expect(wrote).toHaveLength(0);
  });

  it("keeps the stored reading when the re-read comes back unusable", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow({ analysis_result: { already: "there" } });
    adminMock.queueResult("bill_extractions", { data: { engine_result: READING }, error: null });
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    // A 200 carrying nothing that is a reading.
    extractBill.mockResolvedValue({ processed_documents: [] });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(makeRequest({ caseId: "case-1", force: true }));

    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/previous reading is unchanged/i);
  });

  it("refuses the second re-scan", async () => {
    // One per case since 2026-11-18. See src/lib/rescan.ts for why it
    // moved back down from two.
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow(
      { analysis_result: { already: "there" } },
      { rescanned_at: "2026-10-05T00:00:00Z", rescan_count: 1 },
    );

    const res = await POST(makeRequest({ caseId: "case-1", force: true }));
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.rescansRemaining).toBe(0);
    expect(processCase).not.toHaveBeenCalled();
  });

  it("records the re-scan so the next one is refused", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow({ analysis_result: { already: "there" } });
    adminMock.queueResult("bill_extractions", { data: { engine_result: READING }, error: null });
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf"]), error: null });
    extractBill.mockResolvedValue(READING);
    auditBill.mockResolvedValue({
      issues: [],
      risk_level: "Low",
      total_billed: 428.53,
      patient_due: 428.53,
      settlement_options: { aggressive_offer: 100, fair_market_offer: 150, potential_savings: 0 },
    });
    adminMock.queueResult("bills", { data: null, error: null });
    adminMock.queueResult("cases", { data: null, error: null });

    await POST(makeRequest({ caseId: "case-1", force: true }));

    const i = adminMock.from.mock.calls.findIndex(([t]) => t === "cases");
    const update = adminMock.from.mock.results[i].value.update as ReturnType<typeof vi.fn>;
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ rescanned_at: expect.any(String) }));
  });

  it("rejects a non-boolean force", async () => {
    const res = await POST(makeRequest({ caseId: "case-1", force: "yes" }));
    expect(res.status).toBe(400);
  });

  it("processes the bill and writes real analysis to bills and cases", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow();
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    processCase.mockResolvedValue(AI_RESPONSE);
    adminMock.queueResult("bills", { data: null, error: null });
    adminMock.queueResult("cases", { data: null, error: null });

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      errorsDetected: 1,
      savingsFound: 100,
      lineItems: [],
      // Reported so the screen can say how many are left without a
      // refetch. The full allowance here: this was a first scan, not a
      // re-scan, so nothing has been spent.
      rescansRemaining: 1,
    });
    expect(processCase).toHaveBeenCalledWith("case-1", expect.objectContaining({ filename: "bill.pdf" }));

    // Located by table rather than call order: the route now checks the
    // cached AI reading first, so positions shift.
    const callIndex = (table: string) => adminMock.from.mock.calls.findIndex(([t]) => t === table);
    const updateFor = (table: string) =>
      adminMock.from.mock.results[callIndex(table)].value.update as ReturnType<typeof vi.fn>;

    expect(updateFor("bills")).toHaveBeenCalledWith(
      expect.objectContaining({
        provider_name: "North Valley Hospital",
        service_date: "2026-07-18",
        statement_date: "2026-08-01",
      }),
    );

    const caseUpdate = updateFor("cases");
    expect(caseUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        errors_detected: 1,
        savings_found: 100,
        appeal_letter_text: "Dear Billing Manager...",
        ai_summary_text: "Found one issue.",
      }),
    );
  });

  it("returns 500 when the bills update fails", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow();
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    processCase.mockResolvedValue(AI_RESPONSE);
    adminMock.queueResult("bills", { data: null, error: { message: "db exploded" } });

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(500);
  });

  it("returns 500 when the cases update fails", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow();
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    processCase.mockResolvedValue(AI_RESPONSE);
    adminMock.queueResult("bills", { data: null, error: null });
    adminMock.queueResult("cases", { data: null, error: { message: "db exploded" } });

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(500);
  });
  it("does not write to the provider, so the customer still has a decision to make", async () => {
    // This is the whole point of the 2026-11-18 change, and the thing no
    // test asserted before it.
    //
    // The scan used to start the negotiation in this same request, and
    // the engine sends its first letter as part of starting. So the
    // provider heard from us before the customer had seen a single
    // finding -- and the Re-scan and Proceed buttons, which show only
    // while a case has no negotiation_id and no letter_sent_at, could
    // never appear at all. The page test for those buttons passed the
    // whole time, on a fixture whose shape this route never produced.
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow({}, { negotiation_id: null });
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    processCase.mockResolvedValue(AI_RESPONSE);
    adminMock.queueResult("bills", { data: null, error: null });
    adminMock.queueResult("cases", { data: null, error: null });

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(200);
    expect(startNegotiationForCase).not.toHaveBeenCalled();
  });

  it("leaves the case in the state the analysis page offers Re-scan on", async () => {
    // The fixture trap, closed from the writer's end: whatever this route
    // writes to `cases` must not set negotiation_id or letter_sent_at, or
    // the decision point stops existing again and nothing fails.
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow({}, { negotiation_id: null });
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    processCase.mockResolvedValue(AI_RESPONSE);
    adminMock.queueResult("bills", { data: null, error: null });
    adminMock.queueResult("cases", { data: null, error: null });

    await POST(makeRequest({ caseId: "case-1" }));

    const caseUpdates = adminMock.from.mock.calls
      .map((call, index) => ({ table: call[0], result: adminMock.from.mock.results[index] }))
      .filter((entry) => entry.table === "cases")
      .flatMap((entry) => {
        const builder = entry.result?.value as Record<string, { mock?: { calls: unknown[][] } }>;
        return builder?.update?.mock?.calls ?? [];
      });

    expect(caseUpdates.length).toBeGreaterThan(0);
    for (const [written] of caseUpdates) {
      expect(written).not.toHaveProperty("negotiation_id");
      expect(written).not.toHaveProperty("letter_sent_at");
    }
  });

  it("still returns the figures the screen shows", async () => {
    // The customer paid for the reading. Whatever happens to the dispute
    // afterwards, the analysis is theirs and the route hands it back.
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow();
    adminMock.storageDownload.mockResolvedValue({ data: new Blob(["pdf bytes"]), error: null });
    processCase.mockResolvedValue(AI_RESPONSE);
    adminMock.queueResult("bills", { data: null, error: null });
    adminMock.queueResult("cases", { data: null, error: null });

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ errorsDetected: 1 });
  });

  it("re-reading an already-analysed case starts nothing either", async () => {
    // This path used to start a negotiation on purpose, to rescue a case
    // analysed before the engine was wired in. That rescue now belongs to
    // Proceed, which is a button the customer can actually see.
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow({ analysis_result: { any: "thing" } }, { negotiation_id: null });

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(await res.json()).toMatchObject({ alreadyProcessed: true });
    expect(startNegotiationForCase).not.toHaveBeenCalled();
    expect(processCase).not.toHaveBeenCalled();
  });
});

// --- the engine path -------------------------------------------------------
//
// Added 2026-11-11. Before this, the route selected only
// bill_extractions.result -- the ai-service's shape, which the information
// step stopped writing when it moved to the engine -- so it always missed
// the cache, downloaded the file again, and read every bill a second time
// through the weaker service. And the savings it stored came from the
// ai-service's savings_opportunities while the engine negotiated off its
// own audit, so the two disagreed on the same bill.
describe("POST /api/dev/process-with-ai - reading the bill with the engine", () => {
  const ENGINE_RESULT = {
    provider_name: "North Valley Hospital",
    patient_name: "Jordan Taylor",
    account_number: "IMG12345",
    statement_date: "2026-08-01",
    date_of_service: "2026-07-18",
    is_itemized: true,
    total_billed: 12450,
    patient_due: 4450,
    line_items: [
      { description: "ER Visit Level 5", cpt_code: "99285", date: "2026-07-18", quantity: 1, charge_amount: 2500 },
    ],
  };

  const AUDIT = {
    provider_name: "North Valley Hospital",
    patient_name: "Jordan Taylor",
    account_number: "IMG12345",
    total_billed: 12450,
    patient_due: 4450,
    audit_score: 62,
    risk_level: "elevated",
    issues_count: 1,
    needs_review_count: 0,
    flagged_amount: 2500,
    settlement_options: {
      aggressive_offer: 1168.12,
      fair_market_offer: 1800,
      prompt_pay_discount_offer: 2100,
      potential_savings: 2650,
      savings_percentage: 59,
    },
    issues: [
      {
        id: "f1",
        type: "duplicate_charge",
        severity: "critical",
        confidence: "high",
        title: "Possible Duplicate Charge",
        description: "Code 99285 appears twice.",
        disputed_amount: 2500,
        recommendation: "Remove it.",
        statute: "45 CFR 147.136",
        cpt_code: "99285",
      },
    ],
  };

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

  function engineCase() {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow();
    adminMock.queueResult("bill_extractions", { data: { engine_result: ENGINE_RESULT, result: null }, error: null });
  }

  it("uses the reading the engine already made instead of reading it again", async () => {
    engineCase();
    auditBill.mockResolvedValue(AUDIT);

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(200);
    // The whole point: no second read, and no second download.
    expect(processCase).not.toHaveBeenCalled();
    expect(adminMock.storageDownload).not.toHaveBeenCalled();
    expect(auditBill).toHaveBeenCalledTimes(1);
  });

  it("quotes the engine's own savings figure, not a separately computed one", async () => {
    engineCase();
    auditBill.mockResolvedValue(AUDIT);

    const body = await (await POST(makeRequest({ caseId: "case-1" }))).json();

    expect(body.savingsFound).toBe(2650);
    expect(body.savingsFound).toBe(AUDIT.settlement_options.potential_savings);
    expect(body.errorsDetected).toBe(1);
  });

  it("stores that same figure on the case and in the analysis", async () => {
    engineCase();
    auditBill.mockResolvedValue(AUDIT);

    await POST(makeRequest({ caseId: "case-1" }));

    const billUpdate = updatesTo("bills")[0][0] as { analysis_result: { estimatedSavings: string } };
    expect(billUpdate.analysis_result.estimatedSavings).toBe("$2,650.00");
    const caseUpdate = updatesTo("cases").find((args) => "savings_found" in (args[0] as object));
    expect((caseUpdate![0] as { savings_found: number }).savings_found).toBe(2650);
  });

  it("does not overwrite the provider details the information step saved", async () => {
    // The engine's extraction already filled these when it read the bill
    // for the form; re-writing them here would undo anything the customer
    // corrected afterwards.
    engineCase();
    auditBill.mockResolvedValue(AUDIT);

    await POST(makeRequest({ caseId: "case-1" }));

    const billUpdate = updatesTo("bills")[0][0] as Record<string, unknown>;
    expect(Object.keys(billUpdate)).toEqual(["analysis_result"]);
  });

  it("backfills blank provider details on a forced re-scan without overwriting existing ones", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow({
      analysis_result: { old: true },
      provider_name: null,
      provider_address: "Saved By Customer",
      provider_phone: "",
    });
    adminMock.queueResult("bill_extractions", { data: { engine_result: ENGINE_RESULT, result: null }, error: null });
    extractBill.mockResolvedValue({
      ...ENGINE_RESULT,
      provider_name: "North Valley Hospital",
      provider_address: "999 Extracted Way",
      provider_phone: "615-555-0199",
    });
    auditBill.mockResolvedValue(AUDIT);

    const res = await POST(makeRequest({ caseId: "case-1", force: true }));
    expect(res.status).toBe(200);

    const billUpdate = updatesTo("bills")[0][0] as Record<string, unknown>;
    expect(billUpdate.provider_name).toBe("North Valley Hospital");
    expect(billUpdate.provider_phone).toBe("615-555-0199");
    expect(billUpdate.provider_address).toBeUndefined();
  });

  it("works with no ai-service configured at all", async () => {
    // A bill the engine has read does not need it, and refusing here used
    // to block the path that no longer uses it.
    getAiServiceConfig.mockReturnValue(null);
    engineCase();
    auditBill.mockResolvedValue(AUDIT);

    expect((await POST(makeRequest({ caseId: "case-1" }))).status).toBe(200);
  });

  it("reports a failed audit as its own stage", async () => {
    engineCase();
    auditBill.mockRejectedValue(new Error("engine down"));

    const res = await POST(makeRequest({ caseId: "case-1" }));
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body.stage).toBe("engine_audit");
    expect(JSON.stringify(body)).not.toContain("engine down");
  });

  it("falls back to the ai-service reading for a bill read before the switch", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    queueCaseRow();
    adminMock.queueResult("bill_extractions", { data: { engine_result: null, result: AI_RESPONSE }, error: null });

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(200);
    expect(auditBill).not.toHaveBeenCalled();
    // Reused, not re-read.
    expect(processCase).not.toHaveBeenCalled();
  });
});

// Two paid cases were stranded on 2026-11-10/11 with the scan never run
// and nothing in the product able to start it: the admin Retry button was
// inert because this route answered 404 for any case the caller did not
// own. That gate now has a way through for an admin, and only for an
// admin.
describe("an admin restarting a stalled case", () => {
  it("reaches a case the database does not show them, when they run the pipeline", async () => {
    // A System Admin runs the pipeline and has no access to customers.
    serverMock.getUser.mockResolvedValue({ data: { user: { id: "admin-1" } } });
    getDomainAccess.mockResolvedValue("full");
    serverMock.queueResult("cases", { data: null, error: null });
    serverMock.queueResult("profiles", { data: { role: "admin" }, error: null });
    adminMock.queueResult("cases", {
      data: { id: "case-1", user_id: USER.id, bill_id: "bill-1", bills: { ...BILL, analysis_result: { a: 1 } } },
      error: null,
    });

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(await res.json()).toEqual({ ok: true, alreadyProcessed: true });
  });

  function someoneElsesCase() {
    serverMock.getUser.mockResolvedValue({ data: { user: { id: "admin-1" } } });
    serverMock.queueResult("cases", {
      data: { id: "case-1", user_id: "customer-9", bill_id: "bill-1", bills: BILL },
      error: null,
    });
  }

  it("is allowed with full access to the AI pipeline domain", async () => {
    someoneElsesCase();
    serverMock.queueResult("profiles", { data: { role: "admin" }, error: null });
    getDomainAccess.mockResolvedValue("full");
    getAiServiceConfig.mockReturnValue(null);

    const res = await POST(makeRequest({ caseId: "case-1" }));

    // Past the ownership gate: the 503 is the AI service being absent in
    // this test, which is a later check and proves we got through.
    expect(res.status).not.toBe(404);
  });

  it("is refused for an admin without full access", async () => {
    someoneElsesCase();
    serverMock.queueResult("profiles", { data: { role: "admin" }, error: null });
    getDomainAccess.mockResolvedValue("read_only");

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(404);
  });

  it("is refused for a customer looking at someone else's case", async () => {
    // Indistinguishable from a case that does not exist, deliberately.
    someoneElsesCase();
    serverMock.queueResult("profiles", { data: { role: "customer" }, error: null });
    getDomainAccess.mockResolvedValue("full");

    const res = await POST(makeRequest({ caseId: "case-1" }));

    expect(res.status).toBe(404);
  });

  it("may not force a re-scan on the customer's allowance", async () => {
    // A forced re-scan spends one of the customer's two. Starting an
    // analysis that never ran spends nothing.
    someoneElsesCase();
    serverMock.queueResult("profiles", { data: { role: "admin" }, error: null });
    getDomainAccess.mockResolvedValue("full");

    const res = await POST(makeRequest({ caseId: "case-1", force: true }));

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/allowance/i);
  });
});
