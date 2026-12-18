import { describe, expect, it, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  from: vi.fn(),
  getNegotiation: vi.fn(),
  closeAsProviderDisputed: vi.fn(),
  update: vi.fn(),
  sendEmail: vi.fn(),
  notifyCustomer: vi.fn(),
  getDomainAccess: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: h.getUser }, from: h.from }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: h.update }) }));
vi.mock("@/lib/automation-engine", () => ({
  getNegotiation: h.getNegotiation,
  closeAsProviderDisputed: h.closeAsProviderDisputed,
  AutomationEngineError: class AutomationEngineError extends Error {
    status?: number;
  },
}));
vi.mock("@/lib/email", () => ({ sendEmail: h.sendEmail }));
vi.mock("@/lib/customerNotifications", () => ({ notifyCustomer: h.notifyCustomer }));
vi.mock("@/lib/domainAccess", () => ({
  getDomainAccess: h.getDomainAccess,
  hasFullDomainAccess: () => true,
}));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: () => true }));

import { POST } from "./route";

const CASE = { id: "c1", user_id: "u1", status: "awaiting_response", negotiation_id: "n1" };

function req(body: unknown = { reason: "Provider will not move" }) {
  return new Request("http://test/close", { method: "POST", body: JSON.stringify(body) });
}
const params = Promise.resolve({ id: "c1" });

beforeEach(() => {
  vi.clearAllMocks();
  h.getUser.mockResolvedValue({ data: { user: { id: "admin-1" } } });
  h.getDomainAccess.mockResolvedValue("full");
  h.from.mockImplementation((table: string) => ({
    select: () => ({
      eq: () => ({
        single: async () =>
          table === "profiles" ? { data: { role: "admin" } } : { data: CASE },
      }),
    }),
  }));
  h.getNegotiation.mockResolvedValue({ status: "PROVIDER_NO_ERROR", cadence_step: 1 });
  h.closeAsProviderDisputed.mockResolvedValue({ status: "CLOSED_PROVIDER_DISPUTED" });
  h.update.mockImplementation((table: string) => {
    if (table === "cases") {
      return {
        update: () => ({ eq: () => ({ eq: () => ({ select: async () => ({ data: [{ id: "c1" }], error: null }) }) }) }),
      };
    }
    return {
      select: () => ({
        eq: () => ({ single: async () => ({ data: { email: "qa@example.com", communication_language: "en" } }) }),
      }),
    };
  });
  h.sendEmail.mockResolvedValue(undefined);
  h.notifyCustomer.mockResolvedValue(undefined);
});

describe("closing a case the provider disputed", () => {
  it("closes it and tells the customer", async () => {
    const res = await POST(req(), { params });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, emailed: true });
    expect(h.closeAsProviderDisputed).toHaveBeenCalledWith("n1", "Provider will not move");
    expect(h.notifyCustomer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "case_closed_provider_disputed" }),
    );
  });

  // The guard that matters, and the mirror of the non-response close.
  // Closing a silent case this way tells someone their provider refused
  // the dispute when the provider has said nothing at all.
  it("refuses when the provider has not responded", async () => {
    h.getNegotiation.mockResolvedValue({ status: "DISPATCHED", cadence_step: 2 });
    const res = await POST(req(), { params });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/hasn't responded/);
    expect(h.closeAsProviderDisputed).not.toHaveBeenCalled();
  });

  it("does not count follow-ups, because somebody answered", async () => {
    // Zero chases sent: irrelevant here, and fatal to the other close.
    h.getNegotiation.mockResolvedValue({ status: "DISPUTE_ESCALATION", cadence_step: 0 });
    const res = await POST(req(), { params });
    expect(res.status).toBe(200);
  });

  it("refuses a case that is already finished", async () => {
    h.getNegotiation.mockResolvedValue({ status: "CLOSED_PROVIDER_DISPUTED" });
    const res = await POST(req(), { params });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/already finished/);
  });

  it("refuses a caller who is not an admin", async () => {
    h.from.mockImplementation(() => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: { role: "user" } }) }) }),
    }));
    const res = await POST(req(), { params });
    expect(res.status).toBe(403);
    expect(h.closeAsProviderDisputed).not.toHaveBeenCalled();
  });

  // The case is closed either way; a mail failure is a log line, not an
  // error on a completed action.
  it("still reports the close when the email fails", async () => {
    h.sendEmail.mockRejectedValue(new Error("resend down"));
    const res = await POST(req(), { params });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, emailed: false });
  });

  // Two admins clicking at once, or an admin racing anything else.
  it("emails exactly once when another caller got there first", async () => {
    h.update.mockImplementation((table: string) => {
      if (table === "cases") {
        return { update: () => ({ eq: () => ({ eq: () => ({ select: async () => ({ data: [], error: null }) }) }) }) };
      }
      return { select: () => ({ eq: () => ({ single: async () => ({ data: null }) }) }) };
    });
    const res = await POST(req(), { params });
    expect(await res.json()).toMatchObject({ alreadyClosed: true, emailed: false });
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});
