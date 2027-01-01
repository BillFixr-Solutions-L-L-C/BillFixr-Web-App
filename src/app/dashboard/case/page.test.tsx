import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";
import ActiveCasePage from "./page";

const mock = createSupabaseMock();
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => mock.client,
}));
// Stripe's form cannot load here. This stands in for it: it shows the total
// and, like the real one, asks beforeConfirm before charging.
const charged = vi.fn();
vi.mock("@/components/dashboard/PaymentForm", () => ({
  default: ({ total, beforeConfirm, onSuccess }: { total: string; beforeConfirm?: () => Promise<boolean>; onSuccess: () => void }) => (
    <button onClick={async () => { if (!beforeConfirm || (await beforeConfirm())) { charged(total); onSuccess(); } }}>
      Charge {total}
    </button>
  ),
}));
const pollPaymentStatus = vi.fn(async () => ({ status: "pending" }));
vi.mock("@/lib/pollPaymentStatus", () => ({ pollPaymentStatus: () => pollPaymentStatus() }));
const originalBill = vi.fn((): unknown => null);
vi.mock("@/lib/billDocuments", () => ({
  getBillDocuments: async () => [originalBill()],
}));

const CASE_ROW = {
  id: "case-1",
  status: "response_received",
  bills: { filename: "bill.pdf", storage_url: null, uploaded_at: "2026-01-01T00:00:00Z" },
  errors_detected: null,
  savings_found: null,
  appeal_letter_text: null,
  ai_summary_text: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
  mock.queueResult("cases", { data: [CASE_ROW], error: null });
  mock.queueResult("app_settings", { data: { success_fee_percentage: 30 }, error: null });
});

// Every non-list view (received, savings, payment, paid) shares the exact
// same BackToCasesButton component and backToList handler, not bespoke
// per-view logic — these two states are enough to prove the fix works
// generically for all of them.
describe("ActiveCasePage back navigation", () => {
  it("returns to the case list from a detail view", async () => {
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));
    // The detail view: stats the list doesn't show.
    await screen.findByText("Bill Analyzed");

    await user.click(screen.getByRole("button", { name: "← Back to cases" }));

    expect(await screen.findByText("bill.pdf")).toBeInTheDocument();
    expect(screen.queryByText("Bill Analyzed")).not.toBeInTheDocument();
  });

  it("has a way back from the comparison view, reached deeper in the flow", async () => {
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    // An adjusted bill has arrived, which is what puts "Check and
    // Proceed" on screen — without it this never reaches the comparison
    // view and the assertion below would pass for the wrong reason.
    mock.queueResult("letter_events", { data: [], error: null });
    mock.queueResult("case_documents", {
      data: [
        {
          id: "doc-1",
          type: "new_bill",
          filename: "adjusted.pdf",
          storage_url: "u/adjusted.pdf",
          size_bytes: 1024,
          received_on: null,
          created_at: "2026-02-01T00:00:00Z",
        },
      ],
      error: null,
    });

    await user.click(await screen.findByText("bill.pdf"));
    await user.click(await screen.findByRole("button", { name: "Check and Proceed" }));
    await screen.findByText("Over Billed");

    await user.click(screen.getByRole("button", { name: "← Back to cases" }));

    expect(await screen.findByText("bill.pdf")).toBeInTheDocument();
    expect(screen.queryByText("Over Billed")).not.toBeInTheDocument();
  });
});

// Asked for 2026-12-21: "the tracking pixel should be for only admin."
// The opens are still recorded and the admin case screen still reads
// them; what changed is that the customer is not shown the figure.
describe("what the customer is told about their letter", () => {
  const LETTER_CASE = {
    ...CASE_ROW,
    status: "letter_sent",
    appeal_letter_text: "Dear Billing Department",
    letter_sent_at: "2026-02-01T10:00:00Z",
  };

  function withEvents(events: { type: string; occurred_at: string }[]) {
    // beforeEach has already queued a case without a sent letter; without
    // clearing it the page consumes that one and the assertions below
    // would pass or fail for the wrong reason.
    mock.reset();
    mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
    mock.queueResult("cases", { data: [LETTER_CASE], error: null });
    mock.queueResult("app_settings", { data: { success_fee_percentage: 30 }, error: null });
    mock.queueResult("letter_events", { data: events, error: null });
    mock.queueResult("case_documents", { data: [], error: null });
  }

  it("never mentions an open, however many the pixel recorded", async () => {
    const user = userEvent.setup();
    withEvents([
      { type: "email.delivered", occurred_at: "2026-02-01T10:00:05Z" },
      { type: "email.opened", occurred_at: "2026-02-01T11:00:00Z" },
      { type: "email.opened", occurred_at: "2026-02-02T11:00:00Z" },
    ]);

    render(<ActiveCasePage />);
    await user.click(await screen.findByText("bill.pdf"));
    await screen.findByText("Appeal Letter");

    expect(document.body.textContent).not.toMatch(/opened/i);
    expect(screen.getByText("Delivered", { exact: false })).toBeInTheDocument();
  });

  it("still tells them when the letter failed to arrive", async () => {
    // A bounce is the one thing here the customer can act on, so it is
    // not swept up with the open figure.
    const user = userEvent.setup();
    withEvents([{ type: "email.bounced", occurred_at: "2026-02-01T10:00:05Z" }]);

    render(<ActiveCasePage />);
    await user.click(await screen.findByText("bill.pdf"));
    await screen.findByText("Appeal Letter");

    expect(screen.getByText("Delivery failed", { exact: false })).toBeInTheDocument();
  });
});

// The customer's example, verbatim: a $2,000 bill reduced to $500.
// Savings are $1,500 and the fee is a share of that, never of the $500.
async function openComparison(user: ReturnType<typeof userEvent.setup>) {
  mock.queueResult("letter_events", { data: [], error: null });
  mock.queueResult("case_documents", {
    data: [
      {
        id: "doc-1",
        type: "new_bill",
        filename: "adjusted.pdf",
        storage_url: "u/adjusted.pdf",
        size_bytes: 1024,
        received_on: null,
        created_at: "2026-02-01T00:00:00Z",
      },
    ],
    error: null,
  });
  await user.click(await screen.findByText("bill.pdf"));
  // Once the bill is in, the notice above the list has this button too.
  const proceed = await screen.findAllByRole("button", { name: "Check and Proceed" });
  await user.click(proceed[proceed.length - 1]);
  await screen.findByText("Over Billed");
}

describe("ActiveCasePage success fee", () => {
  it("charges the fee on the saving, not on the corrected bill", async () => {
    mock.reset();
    mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
    mock.queueResult("cases", {
      data: [{ ...CASE_ROW, savings_found: 1500, adjusted_total: 500 }],
      error: null,
    });
    mock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });

    const user = userEvent.setup();
    render(<ActiveCasePage />);
    await openComparison(user);

    // 20% of the $1,500 saved is $300. 20% of the $500 corrected bill
    // would be $100, which is what the old "% of the adjusted bill"
    // wording told the customer to expect.
    expect(await screen.findByText(/\$300\.00/)).toBeInTheDocument();
    expect(screen.getByText(/of the \$1,500\.00 we saved you/)).toBeInTheDocument();
    // "Adjusted Bill" is a legitimate heading on this screen; what must
    // not come back is the fee being stated as a share of it.
    expect(screen.queryByText(/% of the adjusted bill/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/\$100/)).not.toBeInTheDocument();
  });

  it("shows the percentage the case started with after the setting has changed", async () => {
    mock.reset();
    mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
    mock.queueResult("cases", {
      data: [{ ...CASE_ROW, savings_found: 1500, adjusted_total: 500, negotiation_id: "neg-1" }],
      error: null,
    });
    mock.queueResult("app_settings", { data: { success_fee_percentage: 30 }, error: null });
    const realFetch = global.fetch;
    global.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "neg-1",
            status: "AWAITING_COMPLETION_FEE",
            total_billed: 2000,
            original_balance_due: 2000,
            settled_amount: 500,
            completion_fee_rate: 0.2,
            updated_at: "2026-11-13T20:46:47Z",
            revised_bill_available: true,
            messages: [],
          }),
          { status: 200 },
        ),
    ) as typeof fetch;

    try {
      const user = userEvent.setup();
      render(<ActiveCasePage />);
      await openComparison(user);

      expect(await screen.findByText(/Our fee is 20% of the \$1,500\.00 we saved you/)).toBeInTheDocument();
      expect(screen.getByText("$300.00")).toBeInTheDocument();
    } finally {
      global.fetch = realFetch;
    }
  });

  it("measures the reduction from what the customer owed, not the hospital's total", async () => {
    mock.reset();
    mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
    mock.queueResult("cases", { data: [{ ...CASE_ROW, savings_found: 2000, adjusted_total: 500, negotiation_id: "neg-1" }], error: null });
    mock.queueResult("letter_events", { data: [], error: null });
    mock.queueResult("case_documents", { data: [], error: null });
    mock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });
    const realFetch = global.fetch;
    global.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "neg-1",
            status: "SETTLEMENT_AGREED",
            total_billed: 12450,
            original_balance_due: 2500,
            settled_amount: 500,
            updated_at: "2026-11-13T20:46:47Z",
            messages: [],
          }),
          { status: 200 },
        ),
    ) as typeof fetch;

    try {
      const user = userEvent.setup();
      render(<ActiveCasePage />);
      await user.click(await screen.findByText("bill.pdf"));

      expect(await screen.findByText(/down from \$2,500/)).toHaveTextContent("$2,000 saved");
      expect(screen.queryByText(/12,450/)).not.toBeInTheDocument();
    } finally {
      global.fetch = realFetch;
    }
  });

  describe("a fee that changes while the payment screen is open", () => {
    async function openPayment(responses: Record<string, unknown>[]) {
      charged.mockClear();
      mock.reset();
      mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
      mock.queueResult("cases", {
        data: [{ ...CASE_ROW, savings_found: 1500, adjusted_total: 500 }],
        error: null,
      });
      mock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });
      const queue = [...responses];
      global.fetch = vi.fn(async (url: RequestInfo | URL) =>
        String(url).includes("create-intent")
          ? new Response(JSON.stringify(queue.shift()), { status: 200 })
          : new Response("{}", { status: 404 }),
      ) as typeof fetch;
      const user = userEvent.setup();
      render(<ActiveCasePage />);
      await openComparison(user);
      await user.click(screen.getByRole("button", { name: /pay with card/i }));
      return user;
    }
    const realFetch = global.fetch;
    afterEach(() => {
      global.fetch = realFetch;
    });

    const OLD = { clientSecret: "s_old", intentId: "pi_old", amount: 295 };

    it("shows the new amount and does not charge", async () => {
      const user = await openPayment([OLD, { clientSecret: "s_new", intentId: "pi_new", amount: 195 }]);
      await user.click(await screen.findByRole("button", { name: "Charge $295.00" }));

      expect(await screen.findByRole("button", { name: "Charge $195.00" })).toBeInTheDocument();
      expect(screen.getByText(/your fee has changed/)).toBeInTheDocument();
      expect(charged).not.toHaveBeenCalled();
    });

    it("charges when the fee is still the same", async () => {
      const user = await openPayment([OLD, OLD]);
      await user.click(await screen.findByRole("button", { name: "Charge $295.00" }));

      await vi.waitFor(() => expect(charged).toHaveBeenCalledWith("$295.00"));
    });
  });

  it("states the basis when the saving is not known yet", async () => {
    mock.reset();
    mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
    mock.queueResult("cases", { data: [{ ...CASE_ROW, adjusted_total: 500 }], error: null });
    mock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });

    const user = userEvent.setup();
    render(<ActiveCasePage />);
    await openComparison(user);

    expect(await screen.findByText(/never of the corrected bill/)).toBeInTheDocument();
  });

  it("says nothing about the fee when the percentage could not be read", async () => {
    // It used to default to 30 in state, so a failed settings read put
    // "30%" on screen while the server charged the real percentage.
    mock.reset();
    mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
    mock.queueResult("cases", {
      data: [{ ...CASE_ROW, savings_found: 1500, adjusted_total: 500 }],
      error: null,
    });
    mock.queueResult("app_settings", { data: null, error: { message: "unavailable" } });

    const user = userEvent.setup();
    render(<ActiveCasePage />);
    await openComparison(user);

    expect(screen.queryByText(/Our fee is/)).not.toBeInTheDocument();
    expect(screen.queryByText(/30%/)).not.toBeInTheDocument();
  });
});

// Reported on 2026-11-13, after a provider was replied to as a test: the
// customer got the "your provider responded" email, opened the case, and
// the reply was nowhere on the screen — the Provider Responses row still
// read "Pending".
//
// The reply is an email on the engine's thread, not a file anyone
// uploads, so nothing in the document list was ever going to carry it.
const REPLY = {
  id: "msg-2",
  direction: "INBOUND" as const,
  sender: "billing@matthewwalker.example",
  recipient: "advocate@billfixr.com",
  subject: "Re: Formal Billing Dispute",
  content_markdown:
    "Dispute accepted ,new bill will be sent\n\nThanks\n\nOn Fri, Nov 13, 2026, 8:44 PM BillFixr Advocate <advocate@billfixr.com>\nwrote:\n\n> Formal Billing Dispute",
  status: "RECEIVED",
  created_at: "2026-11-13T20:46:46Z",
};

const OUR_LETTER = {
  id: "msg-1",
  direction: "OUTBOUND" as const,
  sender: "advocate@billfixr.com",
  recipient: "billing@matthewwalker.example",
  subject: "Formal Billing Dispute",
  content_markdown: "Dear Billing Team, we dispute this bill.",
  status: "SENT",
  created_at: "2026-11-13T20:44:32Z",
};

function withNegotiation(messages: unknown[], status = "HELD_FOR_REVIEW") {
  mock.reset();
  mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
  mock.queueResult("cases", {
    data: [{ ...CASE_ROW, negotiation_id: "neg-1", bill_id: "bill-1" }],
    error: null,
  });
  mock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });
  mock.queueResult("letter_events", { data: [], error: null });
  mock.queueResult("case_documents", { data: [], error: null });
  global.fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          id: "neg-1",
          status,
          total_billed: 1818.13,
          settled_amount: null,
          updated_at: "2026-11-13T20:46:47Z",
          revised_bill_available: false,
          messages,
        }),
        { status: 200 },
      ),
  ) as typeof fetch;
}

describe("the provider's reply", () => {
  it("shows what the provider wrote", async () => {
    withNegotiation([OUR_LETTER, REPLY]);
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));

    expect(await screen.findByText(/Dispute accepted ,new bill will be sent/)).toBeInTheDocument();
    expect(screen.getByText(/billing@matthewwalker.example/)).toBeInTheDocument();
  });

  it("does not read our own letter back to them inside it", async () => {
    // The reply carries our dispute quoted underneath — three thousand
    // characters of our words around one sentence of theirs.
    withNegotiation([OUR_LETTER, REPLY]);
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));
    await screen.findByText(/Dispute accepted/);

    expect(screen.queryByText(/wrote:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Dear Billing Team/)).not.toBeInTheDocument();
  });

  it("stops the Provider Responses row claiming nothing has come back", async () => {
    withNegotiation([OUR_LETTER, REPLY]);
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));
    await screen.findByText(/Dispute accepted/);

    const row = screen.getByText("Provider Responses").closest("div")?.parentElement?.parentElement;
    expect(row).toBeTruthy();
    expect(row!.textContent).toContain("Received");
    expect(row!.textContent).not.toContain("Not yet available");
  });

  it("gives the engine's notice in full, not just its headline", async () => {
    // The subject is "Hospital agreed - we are checking it before
    // confirming". The body is the part that says what they agreed to
    // and that nothing is at risk, and only the subject was shown.
    const notice = {
      id: "msg-3",
      direction: "SYSTEM" as const,
      sender: "engine",
      recipient: "client",
      subject: "Hospital agreed - we are checking it before confirming",
      content_markdown:
        "The hospital agreed to $112.49. One of our findings still needs a person to review it, so we are confirming the details before we accept on your behalf. Nothing is lost and no deadline is running.",
      status: "SENT",
      created_at: "2026-11-13T20:46:47Z",
    };
    withNegotiation([OUR_LETTER, REPLY, notice]);
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));

    expect(await screen.findByText(/Hospital agreed - we are checking it/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing is lost and no deadline is running/)).toBeInTheDocument();
  });

  it("says nothing when the provider has not written back", async () => {
    withNegotiation([OUR_LETTER], "DISPATCHED");
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));
    await screen.findByText("Bill Analyzed");

    // Not "no reply yet" dressed up as one: our own outbound letter must
    // never be shown as if the provider had sent it.
    expect(screen.queryByText(/Your provider's reply/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Dear Billing Team/)).not.toBeInTheDocument();
  });
});

// The Provider Response column on the LIST, which is not the document
// row the test above covers. It reads cases.status and nothing else, so
// until /api/dashboard/cases/reconcile existed it stayed on "Pending"
// for every case except the one the customer had open -- for up to a
// day, until the nightly cron swept.
//
// Reported 2026-12-18: two rows reading "Pending" whose providers had
// replied three days earlier, both sitting in the engine at
// HELD_FOR_REVIEW / IN_REVIEW with the reply already read.
describe("the list's Provider Response column", () => {
  const WAITING = {
    ...CASE_ROW,
    status: "letter_sent",
    negotiation_id: "neg-1",
    bill_id: "bill-1",
    letter_sent_at: "2026-12-14T17:26:49Z",
  };

  function listWithReconcile(changed: string[], answered = true) {
    mock.reset();
    mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
    mock.queueResult("cases", { data: [WAITING], error: null });
    mock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });
    // The re-read after the reconcile reports a change.
    mock.queueResult("cases", { data: [{ ...WAITING, status: "response_received" }], error: null });
    mock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/reconcile")) {
        return answered
          ? new Response(JSON.stringify({ changed }), { status: 200 })
          : new Response("", { status: 502 });
      }
      return new Response(JSON.stringify({ id: "neg-1", status: "IN_REVIEW", messages: [] }), { status: 200 });
    }) as unknown as typeof fetch;
  }

  it("flips to Received once the sweep finds the reply", async () => {
    listWithReconcile(["case-1"]);
    render(<ActiveCasePage />);

    const cell = await screen.findByText("Received");
    expect(cell).toBeInTheDocument();
  });

  it("asks the server to reconcile the whole list, not one case", async () => {
    listWithReconcile([]);
    render(<ActiveCasePage />);
    await screen.findByText("bill.pdf");

    await vi.waitFor(() =>
      expect(global.fetch).toHaveBeenCalledWith("/api/dashboard/cases/reconcile"),
    );
  });

  // A sweep that cannot reach the engine must leave the list alone
  // rather than blanking it or inventing a status.
  it("leaves the row as it was when the sweep fails", async () => {
    listWithReconcile([], false);
    render(<ActiveCasePage />);

    await screen.findByText("bill.pdf");
    expect(await screen.findByText("Pending")).toBeInTheDocument();
    expect(screen.queryByText("Received")).not.toBeInTheDocument();
  });
});

// A row that says "Not yet available" is a statement about the case. With
// the engine unreachable we are in no position to make it: on 2026-12-21 a
// screenshot taken while the free-tier engine was asleep showed Provider
// Responses "Pending" and Follow Up Letter "Not yet available" on a case
// whose letters had gone out and whose provider had already written back.
describe("when the engine cannot be reached", () => {
  function caseWithEngine(respond: (url: string) => Response | null) {
    mock.reset();
    mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
    mock.queueResult("cases", {
      data: [{ ...CASE_ROW, negotiation_id: "neg-1", bill_id: "bill-1" }],
      error: null,
    });
    mock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });
    mock.queueResult("letter_events", { data: [], error: null });
    mock.queueResult("case_documents", { data: [], error: null });
    global.fetch = vi.fn(async (url: string) => {
      const answer = respond(String(url));
      return answer ?? new Response(JSON.stringify({ changed: [] }), { status: 200 });
    }) as unknown as typeof fetch;
  }

  const down = (url: string) =>
    url.includes("/negotiation") ? new Response("", { status: 502 }) : null;

  it("says it could not check rather than that nothing has arrived", async () => {
    caseWithEngine(down);
    const user = userEvent.setup();
    render(<ActiveCasePage />);
    await user.click(await screen.findByText("bill.pdf"));
    await screen.findByText("Bill Analyzed");

    const row = screen.getByText("Provider Responses").closest("div")?.parentElement?.parentElement;
    expect(row!.textContent).toContain("We couldn't check this just now");
    expect(row!.textContent).toContain("Unknown");
    expect(row!.textContent).not.toContain("Not yet available");
    expect(row!.textContent).not.toContain("Pending");
  });

  it("explains why, and offers the one thing that helps", async () => {
    caseWithEngine(down);
    const user = userEvent.setup();
    render(<ActiveCasePage />);
    await user.click(await screen.findByText("bill.pdf"));

    const notice = await screen.findByRole("status");
    expect(notice.textContent).toMatch(/couldn't reach the service/i);
    expect(notice.textContent).toMatch(/Nothing has been lost/i);
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("asks again when Try again is pressed, and clears once it answers", async () => {
    let engineUp = false;
    caseWithEngine((url) => {
      if (!url.includes("/negotiation")) return null;
      return engineUp
        ? new Response(
            JSON.stringify({ id: "neg-1", status: "DISPATCHED", messages: [OUR_LETTER] }),
            { status: 200 },
          )
        : new Response("", { status: 502 });
    });
    const user = userEvent.setup();
    render(<ActiveCasePage />);
    await user.click(await screen.findByText("bill.pdf"));
    await screen.findByRole("status");

    engineUp = true;
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await vi.waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    // And the rows go back to describing the case rather than our reach.
    expect(screen.queryByText(/We couldn't check this just now/)).not.toBeInTheDocument();
    expect(screen.getAllByText("Not yet available").length).toBeGreaterThan(0);
  });

  // The engine answering "this case has no negotiation" is a real answer,
  // not an outage -- those rows genuinely have nothing in them yet.
  it("keeps the ordinary wording when the engine answers 404", async () => {
    caseWithEngine((url) =>
      url.includes("/negotiation") ? new Response(JSON.stringify({ error: "not found" }), { status: 404 }) : null,
    );
    const user = userEvent.setup();
    render(<ActiveCasePage />);
    await user.click(await screen.findByText("bill.pdf"));
    await screen.findByText("Bill Analyzed");

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    const row = screen.getByText("Provider Responses").closest("div")?.parentElement?.parentElement;
    expect(row!.textContent).toContain("Not yet available");
    expect(row!.textContent).not.toContain("We couldn't check this");
  });

  it("does not mark the rows the case record answers for", async () => {
    caseWithEngine(down);
    const user = userEvent.setup();
    render(<ActiveCasePage />);
    await user.click(await screen.findByText("bill.pdf"));
    await screen.findByText("Bill Analyzed");

    // Whether an analysis exists is on the case row, so the engine being
    // down says nothing about it -- overstating what we cannot see is the
    // same mistake in the other direction.
    const row = screen.getByText("Analysis Generated").closest("div")?.parentElement?.parentElement;
    expect(row!.textContent).toContain("Not yet available");
    expect(row!.textContent).not.toContain("We couldn't check this");
  });
});

// Reported 2026-12-30: "I can't still be able to click on the new bill that
// leads to the payment which after payment confirmed then the new bill
// should open."
describe("from the new bill, to paying, to the bill itself", () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  function setup({ engine, stored }: { engine: Record<string, unknown> | null; stored: boolean }) {
    mock.reset();
    mock.getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
    mock.queueResult("cases", {
      data: [{ ...CASE_ROW, savings_found: 1500, adjusted_total: 500, negotiation_id: engine ? "neg-1" : null }],
      error: null,
    });
    mock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });
    mock.queueResult("letter_events", { data: [], error: null });
    mock.queueResult("case_documents", {
      data: stored
        ? [{ id: "doc-1", type: "new_bill", filename: "adjusted.pdf", storage_url: "u/adjusted.pdf", size_bytes: 1, received_on: null, created_at: "2026-02-01T00:00:00Z" }]
        : [],
      error: null,
    });
    global.fetch = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes("create-intent")
        ? new Response(JSON.stringify({ clientSecret: "s", intentId: "pi", amount: 295 }), { status: 200 })
        : engine
          ? new Response(JSON.stringify({ id: "neg-1", total_billed: 2000, original_balance_due: 2000, updated_at: "2026-11-13T20:46:47Z", messages: [], ...engine }), { status: 200 })
          : new Response("{}", { status: 404 }),
    ) as typeof fetch;
  }

  it.each([
    ["the provider sent", { status: "AWAITING_COMPLETION_FEE", settled_amount: 500, revised_bill_available: true }, false, "/api/dashboard/cases/case-1/revised-bill/pdf"],
    ["staff uploaded", null, true, "/api/dashboard/case-documents/doc-1"],
  ])("opens the bill %s once the payment is confirmed", async (_who, engine, stored, url) => {
    setup({ engine, stored });
    pollPaymentStatus.mockResolvedValue({ status: "paid" });
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));
    await user.click(await screen.findByRole("button", { name: "Pay to open" }));
    await user.click(await screen.findByRole("button", { name: /pay with card/i }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Charge $295.00" }));

    const viewer = await screen.findByRole("dialog", { name: "New Bill" });
    expect(viewer.querySelector("iframe")).toHaveAttribute("src", url);

    // Closed, it can be opened again from the same screen.
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open your new bill" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it.each([
    ["the provider sent", { status: "AWAITING_COMPLETION_FEE", settled_amount: 500, revised_bill_available: true }, false],
    ["staff uploaded", null, true],
  ])("before payment links to their own bill and never to the one %s", async (_who, engine, stored) => {
    setup({ engine, stored });
    originalBill.mockReturnValue({ id: "case-1", filename: "bill.pdf", isImage: false, previewUrl: "https://signed/original", downloadUrl: "https://signed/original?download" });
    const user = userEvent.setup();
    const { container } = render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));
    await user.click(await screen.findByRole("button", { name: "Pay to open" }));

    expect(await screen.findByRole("link", { name: "Open bill.pdf in a new tab" })).toHaveAttribute("href", "https://signed/original");
    expect(container.innerHTML).not.toMatch(/revised-bill|case-documents|adjusted\.pdf/);
    originalBill.mockReturnValue(null);
  });

  it("does not open the bill while the payment is unconfirmed", async () => {
    setup({ engine: null, stored: true });
    pollPaymentStatus.mockResolvedValue({ status: "pending" });
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));
    await user.click(await screen.findByRole("button", { name: "Pay to open" }));
    await user.click(await screen.findByRole("button", { name: /pay with card/i }));
    await user.click(await screen.findByRole("button", { name: "Charge $295.00" }));

    expect(await screen.findByText(/Still confirming your payment/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("says the provider sent the old bill again, and links our answer instead of the bill", async () => {
    const counter = { id: "msg-9", direction: "OUTBOUND", status: "SENT", subject: "Re: Corrected bill needed", content_markdown: "x", created_at: "2026-11-13T20:47:00Z", analysis: { event: "REPEAT_BILL_COUNTERED" } };
    const old = { ...REPLY, attachments_locked: true, analysis: { category: "ITEMIZED_BILL_PROVIDED", repeat_bill: true }, attachments: [{ index: 0, filename: "old-bill.jpg", size: 1 }] };
    setup({ stored: false, engine: { status: "COUNTER_OFFER_SENT", revised_bill_available: false, messages: [old, counter] } });
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));
    expect(await screen.findByText(/same bill as before, not a new one.*We've written back/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Read our letter" })).toHaveAttribute(
      "href",
      "/api/dashboard/cases/case-1/engine-letter/msg-9",
    );
    expect(screen.queryByText(/old-bill\.jpg/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pay to open" })).not.toBeInTheDocument();
  });

  it("offers no payment for a bill nobody has priced", async () => {
    setup({
      stored: false,
      engine: {
        status: "ITEMIZED_BILL_RECEIVED",
        revised_bill_available: false,
        messages: [{ ...REPLY, attachments_locked: true, analysis: { category: "ITEMIZED_BILL_PROVIDED" }, attachments: [{ index: 0, filename: "p1.jpg", size: 1 }] }],
      },
    });
    const user = userEvent.setup();
    render(<ActiveCasePage />);

    await user.click(await screen.findByText("bill.pdf"));
    expect((await screen.findAllByText(/confirming what this bill saves you/)).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Pay to open" })).not.toBeInTheDocument();
  });
});

// Reported 2026-12-30: a page left open still said "We're confirming what
// this bill saves you" hours after the bill had been unlocked.
describe("a case page that is left open", () => {
  const realFetch = global.fetch;
  let clock = 0;
  let visibility: DocumentVisibilityState = "visible";
  let locked = true;
  let engineUp = true;
  let asked = 0;

  const ROW = { ...CASE_ROW, negotiation_id: "neg-1" };

  beforeEach(() => {
    mock.reset();
    mock.queueResult("cases", { data: [ROW], error: null });
    mock.queueResult("app_settings", { data: { success_fee_percentage: 20 }, error: null });
    clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    locked = true;
    engineUp = true;
    asked = 0;
    global.fetch = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("create-intent")) {
        return new Response(JSON.stringify({ clientSecret: "s", intentId: "pi", amount: 295 }), { status: 200 });
      }
      if (!String(url).includes("/negotiation")) return new Response("{}", { status: 404 });
      asked += 1;
      if (!engineUp) return new Response("", { status: 502 });
      return new Response(
        JSON.stringify({
          id: "neg-1",
          status: "ITEMIZED_BILL_RECEIVED",
          total_billed: 428.53,
          original_balance_due: 428.53,
          updated_at: "2026-12-24T09:17:03Z",
          revised_bill_available: false,
          messages: [
            {
              id: "m1",
              direction: "INBOUND",
              sender: "Billing",
              subject: "Re",
              content_markdown: "A revised bill attached below",
              status: "RECEIVED",
              created_at: "2026-12-24T09:17:03Z",
              analysis: { category: "ITEMIZED_BILL_PROVIDED" },
              attachments_locked: locked,
              attachments: [{ index: 0, filename: "p1.jpg", size: 1 }],
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = realFetch;
    vi.restoreAllMocks();
  });

  async function openCase() {
    const user = userEvent.setup();
    render(<ActiveCasePage />);
    await user.click(await screen.findByText("bill.pdf"));
    await screen.findAllByText(/confirming what this bill saves you/);
    return user;
  }

  async function comeBackAfter(ms: number) {
    clock += ms;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((r) => setTimeout(r, 20));
    });
  }

  it("opens the bill once it is unlocked, with no reload", async () => {
    await openCase();
    locked = false;
    await comeBackAfter(60_000);

    await vi.waitFor(() => expect(screen.queryByText(/confirming what this bill saves you/)).not.toBeInTheDocument());
    expect(document.querySelector('a[href="/api/dashboard/cases/case-1/replies/m1/attachments/0"]')).toBeInTheDocument();
  });

  it("asks again by itself every minute", async () => {
    const every = vi.spyOn(global, "setInterval");
    await openCase();
    const tick = every.mock.calls.filter(([, ms]) => ms === 60_000).at(-1)![0] as () => void;
    locked = false;
    clock += 60_000;
    await act(async () => tick());

    await vi.waitFor(() => expect(screen.queryByText(/confirming what this bill saves you/)).not.toBeInTheDocument());
  });

  it("shows a bill staff have uploaded since", async () => {
    await openCase();
    mock.queueResult("cases", { data: [ROW], error: null });
    mock.queueResult("letter_events", { data: [], error: null });
    mock.queueResult("case_documents", {
      data: [{ id: "doc-1", type: "new_bill", filename: "adjusted.pdf", storage_url: "u/adjusted.pdf", size_bytes: 1, received_on: null, created_at: "2026-12-30T00:00:00Z" }],
      error: null,
    });
    await comeBackAfter(60_000);

    expect(await screen.findByRole("button", { name: "Check and Proceed" })).toBeInTheDocument();
  });

  it("keeps what is on screen when the check fails", async () => {
    await openCase();
    engineUp = false;
    mock.queueResult("cases", { data: null, error: { message: "offline" } });
    mock.queueResult("letter_events", { data: null, error: { message: "offline" } });
    await comeBackAfter(60_000);

    expect(asked).toBeGreaterThan(1);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByText("A revised bill attached below")).toBeInTheDocument();
    expect(screen.getByText("Bill Analyzed")).toBeInTheDocument();
  });

  it("does not ask while hidden, or again within seconds", async () => {
    await openCase();
    const before = asked;
    visibility = "hidden";
    await comeBackAfter(60_000);
    expect(asked).toBe(before);

    visibility = "visible";
    await comeBackAfter(0);
    expect(asked).toBe(before + 1);
    await comeBackAfter(2_000);
    expect(asked).toBe(before + 1);
  });

  it("leaves the case list alone after going back", async () => {
    const user = await openCase();
    await user.click(screen.getByRole("button", { name: "← Back to cases" }));
    const before = asked;
    await comeBackAfter(60_000);
    expect(asked).toBe(before);
  });
});
