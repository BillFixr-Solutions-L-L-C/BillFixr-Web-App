import { describe, expect, it, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  setAutopilot: vi.fn(),
  sendEmail: vi.fn(),
  notifyCustomer: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/lib/automation-engine", () => ({ setAutopilot: h.setAutopilot }));
vi.mock("@/lib/email", () => ({ sendEmail: h.sendEmail }));
vi.mock("@/lib/customerNotifications", () => ({ notifyCustomer: h.notifyCustomer }));

import { closeCaseAdministratively } from "./closeAdministrative";
import { CaseStatusUpdateError } from "./closeNoResponse";

const CASE = { id: "c1", user_id: "u1", status: "awaiting_response", negotiation_id: "n1" };

function admin({ rows = [{ id: "c1" }] as unknown[] | null, error = null as unknown, language = "en" } = {}) {
  return {
    from: (table: string) => {
      if (table === "cases") {
        return {
          update: (patch: Record<string, unknown>) => {
            h.update(patch);
            return { eq: () => ({ eq: () => ({ select: async () => ({ data: rows, error }) }) }) };
          },
        };
      }
      return {
        select: () => ({
          eq: () => ({
            single: async () => ({ data: { email: "qa@example.com", communication_language: language } }),
          }),
        }),
      };
    },
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.setAutopilot.mockResolvedValue({ status: "success", auto_pilot_enabled: false });
  h.sendEmail.mockResolvedValue(undefined);
  h.notifyCustomer.mockResolvedValue(undefined);
});

describe("closeCaseAdministratively", () => {
  it("records the reason and the note alongside the status", async () => {
    await closeCaseAdministratively(admin(), CASE, { reason: "duplicate_case", note: "same as 4821" });
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "closed",
        closed_reason: "duplicate_case",
        closed_note: "same as 4821",
      }),
    );
    expect(h.update.mock.calls[0][0].closed_at).toEqual(expect.any(String));
  });

  it("writes plain `closed`, never the provider-disputed status", async () => {
    // `closed_no_errors` carries the story that the provider stood by the
    // bill, and its own customer copy. Borrowing it for a case the client
    // simply withdrew would put words in the provider's mouth.
    await closeCaseAdministratively(admin(), CASE, { reason: "client_withdrew" });
    expect(h.update.mock.calls[0][0].status).toBe("closed");
  });

  it("stops autopilot rather than declaring a verdict on the provider", async () => {
    await closeCaseAdministratively(admin(), CASE, { reason: "client_withdrew" });
    expect(h.setAutopilot).toHaveBeenCalledWith("n1", false);
  });

  it("closes a case that never had a negotiation at all", async () => {
    // Most of what this close is for: a duplicate caught before dispatch,
    // a bill settled directly. The other two closes refuse outright
    // without a negotiation id.
    const outcome = await closeCaseAdministratively(
      admin(),
      { ...CASE, negotiation_id: null },
      { reason: "bill_already_settled" },
    );
    expect(h.setAutopilot).not.toHaveBeenCalled();
    expect(outcome.closed).toBe(true);
    expect(outcome.autopilotStopped).toBe(false);
  });

  it("still closes when the engine cannot be reached, and says so", async () => {
    // A close that refuses to happen because a free-tier service is
    // asleep is worse than an engine left answering for a while. Nothing
    // on the negotiation changed, so the two sides cannot disagree.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.setAutopilot.mockRejectedValue(new Error("engine down"));
    const outcome = await closeCaseAdministratively(admin(), CASE, { reason: "client_withdrew" });
    expect(outcome.closed).toBe(true);
    expect(outcome.autopilotStopped).toBe(false);
    expect(h.update).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("tells the customer, in their own language, with the reason's sentence", async () => {
    await closeCaseAdministratively(admin({ language: "es" }), CASE, { reason: "insurance_reprocessed" });
    expect(h.notifyCustomer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "case_closed_administratively", language: "es" }),
    );
    const sent = h.sendEmail.mock.calls[0][0];
    expect(sent.subject).toBe("Su caso se ha cerrado");
    expect(sent.html).toContain("reproces");
  });

  it("never sends the internal note to the customer", async () => {
    // It may name another case, a phone call, or a judgement about the
    // client. None of that belongs in their inbox.
    await closeCaseAdministratively(admin(), CASE, {
      reason: "other",
      note: "client was abusive to support on the phone",
    });
    expect(h.sendEmail.mock.calls[0][0].html).not.toContain("abusive");
  });

  it("leaves no {reason} placeholder in the body", async () => {
    await closeCaseAdministratively(admin(), CASE, { reason: "client_withdrew" });
    expect(h.sendEmail.mock.calls[0][0].html).not.toContain("{reason}");
  });

  it("says nothing twice when another caller got there first", async () => {
    const outcome = await closeCaseAdministratively(admin({ rows: [] }), CASE, { reason: "client_withdrew" });
    expect(outcome.closed).toBe(false);
    expect(h.notifyCustomer).not.toHaveBeenCalled();
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it("raises a status-update failure rather than reporting success", async () => {
    await expect(
      closeCaseAdministratively(admin({ rows: null, error: { message: "boom" } }), CASE, {
        reason: "client_withdrew",
      }),
    ).rejects.toBeInstanceOf(CaseStatusUpdateError);
  });

  it("stays closed when the email cannot be sent", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.sendEmail.mockRejectedValue(new Error("resend down"));
    const outcome = await closeCaseAdministratively(admin(), CASE, { reason: "client_withdrew" });
    expect(outcome.closed).toBe(true);
    expect(outcome.emailed).toBe(false);
    spy.mockRestore();
  });
});
