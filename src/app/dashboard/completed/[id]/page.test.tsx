import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";
import CompletedCaseDetailPage from "./page";

const mock = createSupabaseMock();
const buildCaseDocumentRows = vi.fn();
const loadNegotiation = vi.fn();
const isSuccessFeePaid = vi.fn();

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("notFound() called");
  },
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => mock.client }));
vi.mock("@/lib/caseEngineLetters", () => ({ loadNegotiation: (...a: unknown[]) => loadNegotiation(...a) }));
vi.mock("@/lib/successFeePaid", () => ({ isSuccessFeePaid: (...a: unknown[]) => isSuccessFeePaid(...a) }));
// The list itself has its own tests. What matters here is the source
// this page hands it -- specifically whether it releases the raw file.
vi.mock("@/lib/caseDocuments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/caseDocuments")>()),
  buildCaseDocumentRows: (...a: unknown[]) => buildCaseDocumentRows(...a),
}));

const BILL = {
  id: "bill-1",
  filename: "bill.pdf",
  storage_url: "u/bill.pdf",
  uploaded_at: "2026-12-01T10:00:00Z",
  analysis_result: { ok: true },
};

function queueCase(status: string, negotiationId: string | null = "n1") {
  mock.queueResult("cases", {
    data: {
      id: "case-1",
      status,
      errors_detected: 2,
      savings_found: 400,
      appeal_letter_text: "Dear Billing",
      letter_sent_at: "2026-12-01T11:00:00Z",
      created_at: "2026-12-01T10:00:00Z",
      negotiation_id: negotiationId,
      bills: BILL,
    },
    error: null,
  });
  mock.queueResult("case_documents", { data: [], error: null });
}

async function sourceFor(status: string, opts: { negotiation?: unknown; feePaid?: boolean } = {}) {
  mock.reset();
  buildCaseDocumentRows.mockClear();
  mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
  loadNegotiation.mockResolvedValue(opts.negotiation ?? null);
  isSuccessFeePaid.mockResolvedValue(opts.feePaid ?? false);
  buildCaseDocumentRows.mockResolvedValue([]);
  queueCase(status, opts.negotiation === undefined ? null : "n1");
  render(await CompletedCaseDetailPage({ params: Promise.resolve({ id: "case-1" }) }));
  return buildCaseDocumentRows.mock.calls[0][1] as { signStored: boolean; completionFeePaid: boolean };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// The widest hole of the watermark set, and the one a fix to the
// watermarking route would not have touched: a signed storage URL hands
// over the raw bytes and never passes through the marker at all. This
// page admits any status isCaseCompleted() accepts, which includes
// `resolved` -- reduction agreed, success fee outstanding.
describe("what the completed case screen releases", () => {
  it("does not sign storage for a resolved case with the fee outstanding", async () => {
    const source = await sourceFor("resolved");
    expect(source.signStored).toBe(false);
    expect(source.completionFeePaid).toBe(false);
  });

  it("signs storage once the fee is paid", async () => {
    const source = await sourceFor("paid");
    expect(source.signStored).toBe(true);
    expect(source.completionFeePaid).toBe(true);
  });

  it("signs storage on an ending that charges no fee", async () => {
    for (const status of ["closed", "closed_no_errors"]) {
      const source = await sourceFor(status);
      expect(source.signStored).toBe(true);
    }
  });

  it("takes the engine's word for a resolved case it has paid", async () => {
    // The webhook moves `resolved` to `paid`; until it does, the engine
    // already knows the completion fee landed.
    const source = await sourceFor("resolved", {
      negotiation: { completion_paid: true, messages: [], revised_bill_available: false },
    });
    expect(source.signStored).toBe(true);
  });

  it("falls back to the payment record when there is no negotiation", async () => {
    const source = await sourceFor("resolved", { feePaid: true });
    expect(isSuccessFeePaid).toHaveBeenCalled();
    expect(source.signStored).toBe(true);
  });
});
