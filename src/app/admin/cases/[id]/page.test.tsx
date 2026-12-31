import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";
import { AutomationEngineError } from "@/lib/automation-engine";
import CaseDetailPage from "./page";

const mock = createSupabaseMock();
const getDomainAccess = vi.fn();
const getNegotiation = vi.fn();

// The page renders several client panels that call useRouter, which has
// no app-router context under vitest.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/admin/cases/case-1",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("notFound() called");
  },
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => mock.client }));
vi.mock("@/lib/domainAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domainAccess")>()),
  getDomainAccess: (...a: unknown[]) => getDomainAccess(...a),
}));
vi.mock("@/lib/automation-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automation-engine")>()),
  getNegotiation: (...a: unknown[]) => getNegotiation(...a),
}));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: () => true }));
// The document list is built and signed elsewhere and has its own tests;
// what matters here is the decision the page makes about the engine.
vi.mock("@/lib/caseDocuments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/caseDocuments")>()),
  buildCaseDocumentRows: async () => [],
}));

const CASE = {
  id: "case-1",
  status: "awaiting_response",
  created_at: "2026-12-01T10:00:00Z",
  letter_sent_at: "2026-12-01T11:00:00Z",
  appeal_letter_text: "Dear Billing Department",
  admin_analysis: null,
  manual_notes: null,
  override_reason: null,
  approval_chain: null,
  manual_review_status: null,
  negotiation_id: "neg-1",
  profiles: { name: "Jordan Taylor" },
  bills: {
    id: "bill-1",
    filename: "bill.png",
    storage_url: "u/bill.png",
    status: "analyzed",
    uploaded_at: "2026-12-01T09:00:00Z",
    analysis_result: null,
    provider_address: null,
  },
};

function renderPage() {
  mock.queueResult("cases", { data: CASE, error: null });
  return CaseDetailPage({ params: Promise.resolve({ id: "case-1" }) });
}

const NOTICE = /automation engine could not be reached/i;

beforeEach(() => {
  mock.reset();
  vi.clearAllMocks();
  getDomainAccess.mockResolvedValue("full");
});

describe("a bill the engine is holding", () => {
  const held = (analysis: Record<string, unknown>) => ({
    id: "neg-1",
    status: "COUNTER_OFFER_SENT",
    total_billed: 1818.13,
    original_balance_due: 428.53,
    settled_amount: null,
    messages: [
      { id: "m1", direction: "INBOUND", status: "RECEIVED", sender: "b@x.test", subject: "Re", content_markdown: "New bill", created_at: "2026-12-05T00:00:00Z", analysis, attachments: [{ index: 0, filename: "p.jpg" }], attachments_locked: true },
    ],
  });

  it("asks for the amount when it could not be read", async () => {
    getNegotiation.mockResolvedValue(held({}));
    render(await renderPage());
    expect(screen.getByText("New bill needs an amount")).toBeInTheDocument();
  });

  it("says so when it is the old bill, and asks for nothing", async () => {
    getNegotiation.mockResolvedValue(held({ repeat_bill: true }));
    render(await renderPage());
    expect(screen.getByText("The provider sent the old bill again")).toBeInTheDocument();
    expect(screen.queryByText("New bill needs an amount")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Read the bill again" })).not.toBeInTheDocument();
  });
});

// Reported 2026-12-21: "All the provider response, the follow up letter on
// a case is not showing for the admin but showing for the client." The
// engine was down; the page swallowed the failure and rendered it as a
// case the provider had never answered.
describe("the admin case screen when the engine cannot be reached", () => {
  it("says so when the engine sheds the request", async () => {
    getNegotiation.mockRejectedValue(new AutomationEngineError("down", 503, ""));

    render(await renderPage());

    expect(screen.getByText(NOTICE)).toBeTruthy();
  });

  it("says so when the engine times out", async () => {
    const timeout = new Error("timed out");
    timeout.name = "AutomationEngineTimeoutError";
    getNegotiation.mockRejectedValue(timeout);

    render(await renderPage());

    expect(screen.getByText(NOTICE)).toBeTruthy();
  });

  it("stays quiet when the engine answers that there is no such negotiation", async () => {
    // A 404 is a real answer, not an outage. Warning here would cry wolf
    // on every case the engine has genuinely never heard of.
    getNegotiation.mockRejectedValue(new AutomationEngineError("no such negotiation", 404, ""));

    render(await renderPage());

    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it("stays quiet when the engine answers normally", async () => {
    getNegotiation.mockResolvedValue({ id: "neg-1", status: "IN_PROGRESS", messages: [] });

    render(await renderPage());

    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it("does not claim an outage on a case that never started a negotiation", async () => {
    // Nothing is asked of the engine at all, so there is nothing to fail.
    mock.reset();
    mock.queueResult("cases", { data: { ...CASE, negotiation_id: null }, error: null });

    render(await CaseDetailPage({ params: Promise.resolve({ id: "case-1" }) }));

    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(getNegotiation).not.toHaveBeenCalled();
  });
});
