import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const adminMock = createSupabaseMock();
const auditBill = vi.fn();
const generateLetter = vi.fn();
const getAutomationEngineConfig = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => serverMock.client),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => adminMock.client),
}));
vi.mock("@/lib/automation-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automation-engine")>()),
  auditBill: (...a: unknown[]) => auditBill(...a),
  generateLetter: (...a: unknown[]) => generateLetter(...a),
  getAutomationEngineConfig: () => getAutomationEngineConfig(),
}));

const { PATCH, GET, POST } = await import("./route");

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/dashboard/cases/case-1/appeal-letter", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}
const params = Promise.resolve({ id: "case-1" });
const USER = { id: "user-1" };

beforeEach(() => {
  vi.clearAllMocks();
  serverMock.reset();
  adminMock.reset();
  auditBill.mockReset();
  generateLetter.mockReset();
  getAutomationEngineConfig.mockReturnValue({ baseUrl: "http://engine" });
});

describe("PATCH /api/dashboard/cases/[id]/appeal-letter", () => {
  it("rejects empty or non-string text", async () => {
    expect((await PATCH(makeRequest({ text: "   " }), { params })).status).toBe(400);
    expect((await PATCH(makeRequest({ text: 5 }), { params })).status).toBe(400);
  });

  it("rejects an oversized letter", async () => {
    const res = await PATCH(makeRequest({ text: "a".repeat(20001) }), { params });
    expect(res.status).toBe(400);
  });

  it("returns 401 without a session", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    expect((await PATCH(makeRequest({ text: "hi" }), { params })).status).toBe(401);
  });

  it("returns 404 for someone else's case", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { id: "case-1", user_id: "other", letter_sent_at: null }, error: null });
    expect((await PATCH(makeRequest({ text: "hi" }), { params })).status).toBe(404);
    expect(adminMock.from).not.toHaveBeenCalled();
  });

  it("refuses to edit a letter that was already sent", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: { id: "case-1", user_id: USER.id, letter_sent_at: "2026-09-28T10:00:00Z" },
      error: null,
    });
    expect((await PATCH(makeRequest({ text: "hi" }), { params })).status).toBe(409);
    expect(adminMock.from).not.toHaveBeenCalled();
  });

  it("saves the letter with the service role for the owner", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { id: "case-1", user_id: USER.id, letter_sent_at: null }, error: null });
    adminMock.queueResult("cases", { data: null, error: null });

    const res = await PATCH(makeRequest({ text: "Dear Billing," }), { params });

    expect(res.status).toBe(200);
    expect(adminMock.from).toHaveBeenCalledWith("cases");
  });

  it("returns 500 when the write fails", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { id: "case-1", user_id: USER.id, letter_sent_at: null }, error: null });
    adminMock.queueResult("cases", { data: null, error: { message: "db down" } });
    expect((await PATCH(makeRequest({ text: "hi" }), { params })).status).toBe(500);
  });
});

// Reported by Segun on 2026-11-18: "appeal letter is under AI generated
// docs instead of appeal letter."
//
// This route had only PATCH, so a customer could edit their appeal letter
// and never open it. The admin side has had a GET all along. The Active
// Case document list therefore showed an "Appeal Letter" row with no link
// on it, and the only way to read the letter was to open the analysis --
// the AI-generated document -- and find it as a card inside.
describe("GET /api/dashboard/cases/[id]/appeal-letter", () => {
  function get(url = "http://localhost/api/dashboard/cases/case-1/appeal-letter") {
    return GET(new Request(url), { params });
  }

  it("serves the letter as a PDF to the customer it belongs to", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: { id: "case-1", user_id: "user-1", status: "letter_sent", appeal_letter_text: "Dear Billing" },
      error: null,
    });

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
  });

  it("downloads it as an attachment when asked", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: { id: "case-1", user_id: "user-1", status: "letter_sent", appeal_letter_text: "Dear Billing" },
      error: null,
    });

    const res = await get("http://localhost/api/dashboard/cases/case-1/appeal-letter?download=1");

    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("will not serve someone else's letter", async () => {
    // Same answer as a case that does not exist: an id that is not yours
    // must not be distinguishable from one that was never there.
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: { id: "case-1", user_id: "someone-else", status: "letter_sent", appeal_letter_text: "Dear Billing" },
      error: null,
    });

    const res = await get();

    expect(res.status).toBe(404);
  });

  it("refuses an unauthenticated reader", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });

    expect((await get()).status).toBe(401);
  });

  it("is a 404 while the letter has not been written", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: { id: "case-1", user_id: "user-1", status: "analyzed", appeal_letter_text: null },
      error: null,
    });

    expect((await get()).status).toBe(404);
  });

  it("never caches, because the letter is editable until it is sent", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: { id: "case-1", user_id: "user-1", status: "letter_sent", appeal_letter_text: "Dear Billing" },
      error: null,
    });

    expect((await get()).headers.get("Cache-Control")).toBe("private, no-store");
  });
});

describe("POST /api/dashboard/cases/[id]/appeal-letter", () => {
  function post(body?: unknown) {
    return POST(
      new Request("http://localhost/api/dashboard/cases/case-1/appeal-letter", {
        method: "POST",
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      { params },
    );
  }

  it("drafts and stores the appeal letter on demand when decoupled from the scan", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: {
        id: "case-1",
        user_id: USER.id,
        bill_id: "bill-1",
        appeal_letter_text: null,
        letter_sent_at: null,
        admin_analysis: { ocrDataExtraction: [], riskAssessment: [], negotiationTimeline: [], replyDrafts: [] },
        bills: { id: "bill-1", provider_name: "Riverside General", service_date: "2026-07-14", statement_date: "2026-07-20" },
      },
      error: null,
    });
    adminMock.queueResult("bill_extractions", {
      data: {
        engine_result: {
          provider_name: "Riverside General",
          patient_name: "Jordan",
          account_number: "ACC-1",
          total_billed: 1200,
          patient_due: 600,
          is_itemized: true,
          line_items: [{ line_id: "L1", description: "ER Visit", cpt_code: "99284", date: "2026-07-14", quantity: 1, charge_amount: 1200 }],
        },
        result: null,
      },
      error: null,
    });
    auditBill.mockResolvedValue({
      provider_name: "Riverside General",
      settlement_options: { aggressive_offer: 350, fair_market_offer: 450, potential_savings: 250 },
      issues: [],
    });
    generateLetter.mockResolvedValue({ letter_markdown: "Formal Dispute Letter Body" });
    adminMock.queueResult("cases", { data: null, error: null });

    const res = await post();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, text: "Formal Dispute Letter Body" });
    expect(auditBill).toHaveBeenCalledTimes(1);
    expect(generateLetter).toHaveBeenCalledTimes(1);
  });

  it("asks the engine for the deterministic letter, the one with the breakdown", async () => {
    // Reported 2026-12-22: "go back to the prev appeal letter that shows
    // the breakdown". Until 5663d50 this text was read back from the
    // negotiation's first sent message -- the engine's own template,
    // which carries the BILLING ITEMS TO VERIFY table. Drafting moved to
    // the model, and the table stopped appearing.
    //
    // Asserted on the argument rather than on the returned markdown
    // because the engine is mocked here: the fourth argument IS the fix,
    // and the table itself is checked on the engine side in
    // tests/test_the_letter_shows_the_breakdown.py.
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: {
        id: "case-1",
        user_id: "user-1",
        bill_id: "bill-1",
        appeal_letter_text: null,
        letter_sent_at: null,
        admin_analysis: null,
        bills: { id: "bill-1", provider_name: "Riverside General" },
      },
      error: null,
    });
    adminMock.queueResult("bill_extractions", {
      data: { engine_result: { provider_name: "Riverside General", line_items: [] } },
      error: null,
    });
    auditBill.mockResolvedValue({
      provider_name: "Riverside General",
      settlement_options: { aggressive_offer: 350, fair_market_offer: 450 },
      issues: [],
    });
    generateLetter.mockResolvedValue({ letter_markdown: "Formal Dispute Letter Body" });
    adminMock.queueResult("cases", { data: null, error: null });

    expect((await post()).status).toBe(200);
    expect(generateLetter).toHaveBeenCalledWith(
      expect.anything(),
      350,
      "fair_market",
      true,
    );
  });

  it("returns the existing letter immediately without calling the engine when already drafted", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: {
        id: "case-1",
        user_id: USER.id,
        bill_id: "bill-1",
        appeal_letter_text: "Existing Draft",
        letter_sent_at: null,
        admin_analysis: null,
        bills: { id: "bill-1", provider_name: "Riverside General", service_date: null, statement_date: null },
      },
      error: null,
    });

    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, text: "Existing Draft", alreadyGenerated: true });
    expect(auditBill).not.toHaveBeenCalled();
    expect(generateLetter).not.toHaveBeenCalled();
  });

  it("refuses to regenerate a letter that was already sent", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: {
        id: "case-1",
        user_id: USER.id,
        bill_id: "bill-1",
        appeal_letter_text: "Sent Letter",
        letter_sent_at: "2026-09-28T10:00:00Z",
        admin_analysis: null,
        bills: { id: "bill-1", provider_name: "Riverside General", service_date: null, statement_date: null },
      },
      error: null,
    });

    expect((await post({ force: true })).status).toBe(409);
  });
});

// The watermark on the appeal letter came off at isCaseCompleted(), the
// same one-step-early release as the stored documents and the engine
// letters. `resolved` means the reduction is agreed and the fee is not
// yet paid.
describe("the watermark on the appeal letter PDF", () => {
  // The clock is frozen for the same reason as src/lib/letterPdf.test.ts:
  // pdf-lib writes a creation timestamp into a compressed object stream,
  // so two unmarked letters generated moments apart can differ by a byte
  // and the equality assertion below would fail at random. Only Date is
  // faked.
  beforeAll(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") }));
  afterAll(() => vi.useRealTimers());

  async function pdfFor(status: string) {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", {
      data: { id: "case-1", user_id: "user-1", status, appeal_letter_text: "Dear Billing" },
      error: null,
    });
    const res = await GET(new Request("http://localhost/api/dashboard/cases/case-1/appeal-letter"), { params });
    expect(res.status).toBe(200);
    return Buffer.from(await res.arrayBuffer());
  }

  it("is still on while the fee is outstanding", async () => {
    // Compared against a paid case rather than a fixed number: what
    // matters is that one carries the mark and the other does not.
    const resolved = await pdfFor("resolved");
    const paid = await pdfFor("paid");
    expect(resolved.byteLength).toBeGreaterThan(paid.byteLength);
  });

  it("comes off on an ending that charges no fee", async () => {
    const closed = await pdfFor("closed");
    const paid = await pdfFor("paid");
    expect(closed.equals(paid)).toBe(true);
  });

  it("is on for a case still being worked", async () => {
    const sent = await pdfFor("letter_sent");
    const paid = await pdfFor("paid");
    expect(sent.byteLength).toBeGreaterThan(paid.byteLength);
  });
});
