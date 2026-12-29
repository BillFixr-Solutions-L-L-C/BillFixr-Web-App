import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";
import DocumentAnalysisPage from "./page";

const mock = createSupabaseMock();
const getDomainAccess = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => mock.client,
}));
vi.mock("@/lib/domainAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domainAccess")>()),
  getDomainAccess: (...a: unknown[]) => getDomainAccess(...a),
}));
vi.mock("@/lib/billDocuments", () => ({
  getBillDocuments: async () => [{ id: "bill-1", filename: "bill.png", previewUrl: null, downloadUrl: null }],
}));

// The page under test renders one client component. Capturing its props
// is the whole point: what is being tested is the decision the server
// makes, not how a button looks.
let props: Record<string, unknown> = {};
vi.mock("@/components/dashboard/DocumentAnalysisClient", () => ({
  default: (received: Record<string, unknown>) => {
    props = received;
    return <div data-testid="analysis" />;
  },
}));

const BILL = {
  id: "bill-1",
  filename: "bill.png",
  storage_url: "u/bill.png",
  status: "analyzed",
  provider_name: "Matthew Walker",
  service_date: null,
  statement_date: null,
  analysis_result: { analysisSummary: "Two issues found." },
};

const CASE = {
  id: "case-1",
  status: "analyzed",
  errors_detected: 2,
  appeal_letter_text: null,
  provider_email: null,
  letter_sent_at: null,
  negotiation_id: null,
  rescanned_at: null,
  rescan_count: 0,
};

// props is Record<string, unknown>, so reading fields off the captured
// appeal letter needs a shape. Only the fields these tests assert on.
type CapturedAppealLetter = { text: string | null; sentAt: string | null; canGenerate: boolean };
function appealLetterOf(captured: Record<string, unknown>): CapturedAppealLetter | null {
  return (captured.appealLetter ?? null) as CapturedAppealLetter | null;
}

async function renderPage() {
  props = {};
  render(await DocumentAnalysisPage({ params: Promise.resolve({ id: "bill-1" }) }));
  return props;
}

beforeEach(() => {
  mock.reset();
  vi.clearAllMocks();
  mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
  // Not staff unless a test says so.
  getDomainAccess.mockResolvedValue("none");
});

// Asked for on 2026-11-13: Re-scan and Proceed should only be on this
// page while the process is still running up to the dispute going out —
// "By the time they are opening the Analysis on the active case it
// shouldn't show rescan or proceed."
describe("the analysis page's actions", () => {
  it("offers them while the dispute has not gone to the provider", async () => {
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", { data: CASE, error: null });

    expect((await renderPage()).atDecisionPoint).toBe(true);
  });

  it("withholds them once the appeal letter is with the provider", async () => {
    // The dispute was written from this analysis. Re-reading the bill now
    // would replace the findings the provider is answering.
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", {
      data: { ...CASE, status: "letter_sent", letter_sent_at: "2026-11-13T20:44:39Z", negotiation_id: "neg-1" },
      error: null,
    });

    expect((await renderPage()).atDecisionPoint).toBe(false);
  });

  it("withholds them on a negotiation whose send is not recorded yet", async () => {
    // A negotiation exists, so the engine is already talking to the
    // provider, whether or not letter_sent_at caught up.
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", { data: { ...CASE, negotiation_id: "neg-1" }, error: null });

    expect((await renderPage()).atDecisionPoint).toBe(false);
  });

});

// Reported 2026-12-21: "The Appeal letter should not be attached to the
// analysis where they haven't rescan even clicked on proceed ... it is
// when I proceed the Appeal letter be generated and will be on the flow
// where client can click, to view it or download it."
describe("the appeal letter on the analysis page", () => {
  it("is absent before the customer has proceeded", async () => {
    // The AI writes a draft as soon as the bill is analysed. That draft is
    // still editable and no provider has seen it, so offering it here
    // shows a version that is not the one that goes out.
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", { data: { ...CASE, appeal_letter_text: "Dear Billing Department" }, error: null });

    expect((await renderPage()).appealLetter).toBeNull();
  });

  it("appears once Proceed has started the negotiation", async () => {
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", {
      data: { ...CASE, negotiation_id: "neg-1", appeal_letter_text: "Dear Billing Department" },
      error: null,
    });

    const appealLetter = appealLetterOf(await renderPage());

    expect(appealLetter).not.toBeNull();
    expect(appealLetter!.text).toBe("Dear Billing Department");
  });

  it("appears once the letter has been sent", async () => {
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", {
      data: {
        ...CASE,
        status: "letter_sent",
        letter_sent_at: "2026-12-21T20:44:39Z",
        appeal_letter_text: "Dear Billing Department",
      },
      error: null,
    });

    const appealLetter = appealLetterOf(await renderPage());

    expect(appealLetter).not.toBeNull();
    expect(appealLetter!.sentAt).toBe("2026-12-21T20:44:39Z");
  });

  it("never offers the customer a draft of their own", async () => {
    // Generation is Proceed's job: the engine writes the letter, sends it
    // and startNegotiation reads the text back. By the time the card is
    // visible there is nothing left to generate, and drafting a second
    // letter over the engine's would be a different document from the one
    // the provider holds.
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", { data: { ...CASE, negotiation_id: "neg-1" }, error: null });

    expect(appealLetterOf(await renderPage())!.canGenerate).toBe(false);
  });
});

describe("the analysis page's actions, continued", () => {
  it("does not decide it on the commitment fee", async () => {
    // The other candidate, and the wrong one: the $5 is paid before the
    // bill is read, so "analysed but unpaid" never happens and gating on
    // it would hide the buttons always, for a reason that is not true.
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", { data: CASE, error: null });

    await renderPage();

    expect(mock.from).not.toHaveBeenCalledWith("payment_records");
  });

  it("withholds them on a bill with no case at all", async () => {
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", { data: null, error: null });

    const captured = await renderPage();
    expect(captured.atDecisionPoint).toBe(false);
    expect(captured.caseId).toBe(null);
  });
});

// Staff reading a customer's analysis.
//
// The admin case screen lists an "Analysis Generated" row. Until
// 2026-11-24 it carried no link, because this page was scoped to the
// owner: an admin following it got a 404, so the team could see that an
// analysis existed and had no way to read it.
describe("an admin opening a customer's analysis", () => {
  function asStaff(access: string, caseOverrides: Record<string, unknown> = {}) {
    // The customer-scoped read finds nothing: this bill is not theirs.
    mock.queueResult("bills", { data: null, error: null });
    getDomainAccess.mockResolvedValue(access);
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", { data: { ...CASE, ...caseOverrides }, error: null });
  }

  it("reads it when they have client_data access", async () => {
    asStaff("full");

    const captured = await renderPage();

    expect(captured.analysis).toBeDefined();
  });

  it("is refused when the database does not show them this customer's bill", async () => {
    // A contractor who has not been assigned the customer: their role
    // reaches client data, and their own read still finds nothing.
    mock.queueResult("bills", { data: null, error: null });
    mock.queueResult("bills", { data: null, error: null });
    getDomainAccess.mockResolvedValue("assigned_only");

    await expect(renderPage()).rejects.toThrow();
  });

  it("is refused without it", async () => {
    mock.queueResult("bills", { data: null, error: null });
    getDomainAccess.mockResolvedValue("none");

    await expect(renderPage()).rejects.toThrow();
  });

  it("still shows them the appeal letter on a case at the decision point", async () => {
    // Staff read the case, they do not decide it -- and the controls that
    // would commit it are already withheld from them, so the reason the
    // customer must not see a draft here does not apply.
    asStaff("full", { letter_sent_at: null, negotiation_id: null });

    const captured = await renderPage();

    expect(appealLetterOf(captured)).not.toBeNull();
    expect(appealLetterOf(captured)!.canGenerate).toBe(false);
  });

  it("never offers them Re-scan or Proceed", async () => {
    // Re-scan spends the customer's allowance and Proceed writes to their
    // provider. Neither is staff's to press, even on a case sitting
    // exactly at the decision point.
    asStaff("full", { letter_sent_at: null, negotiation_id: null });

    const captured = await renderPage();

    expect(captured.atDecisionPoint).toBe(false);
  });

  it("still offers them to the customer whose case it is", async () => {
    // The owner-scoped read succeeds, so nothing staff-related happens.
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", { data: CASE, error: null });

    const captured = await renderPage();

    expect(captured.atDecisionPoint).toBe(true);
  });
});

// The mark used to come off at isCaseCompleted(), which counts
// `resolved` -- a reduction agreed with the success fee still
// outstanding. The analysis and the appeal letter on it both went
// unmarked a step before they were paid for.
describe("the watermark on the analysis", () => {
  async function renderAt(status: string) {
    mock.queueResult("bills", { data: BILL, error: null });
    mock.queueResult("cases", {
      data: { ...CASE, status, appeal_letter_text: "Dear Billing", letter_sent_at: "2026-12-01T00:00:00Z", negotiation_id: "neg-1" },
      error: null,
    });
    return renderPage();
  }

  it("is on while the fee is still outstanding", async () => {
    const captured = await renderAt("resolved");
    expect(captured.watermark).toBe(true);
    expect((captured.appealLetter as { watermark: string | null }).watermark).toBe("BillFixr");
  });

  it("comes off once the fee is paid", async () => {
    const captured = await renderAt("paid");
    expect(captured.watermark).toBe(false);
    expect((captured.appealLetter as { watermark: string | null }).watermark).toBeNull();
  });

  it("comes off on an ending that charges no fee", async () => {
    expect((await renderAt("closed")).watermark).toBe(false);
    expect((await renderAt("closed_no_errors")).watermark).toBe(false);
  });

  it("is on for a case still being worked", async () => {
    expect((await renderAt("awaiting_response")).watermark).toBe(true);
  });
});
