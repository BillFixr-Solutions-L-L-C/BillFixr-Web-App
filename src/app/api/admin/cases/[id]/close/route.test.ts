import { describe, expect, it, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  from: vi.fn(),
  closeCaseAdministratively: vi.fn(),
  getDomainAccess: vi.fn(),
  hasFullDomainAccess: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: h.getUser }, from: h.from }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/closeAdministrative", () => ({ closeCaseAdministratively: h.closeCaseAdministratively }));
vi.mock("@/lib/domainAccess", () => ({
  getDomainAccess: h.getDomainAccess,
  hasFullDomainAccess: h.hasFullDomainAccess,
}));

import { POST } from "./route";
import { CaseStatusUpdateError } from "@/lib/closeNoResponse";

const CASE = { id: "c1", user_id: "u1", status: "awaiting_response", negotiation_id: "n1" };

function req(body: unknown = { reason: "client_withdrew" }, raw?: string) {
  return new Request("http://test/close", {
    method: "POST",
    body: raw ?? JSON.stringify(body),
  });
}
const params = Promise.resolve({ id: "c1" });

function caseIs(status: string, negotiationId: string | null = "n1") {
  h.from.mockImplementation((table: string) => ({
    select: () => ({
      eq: () => ({
        single: async () =>
          table === "profiles"
            ? { data: { role: "admin" } }
            : { data: { ...CASE, status, negotiation_id: negotiationId } },
      }),
    }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.getUser.mockResolvedValue({ data: { user: { id: "admin-1" } } });
  h.getDomainAccess.mockResolvedValue("full");
  h.hasFullDomainAccess.mockReturnValue(true);
  h.closeCaseAdministratively.mockResolvedValue({ closed: true, emailed: true, autopilotStopped: true });
  caseIs("awaiting_response");
});

describe("POST /api/admin/cases/[id]/close", () => {
  it("closes the case for a reason it recognises", async () => {
    const res = await POST(req({ reason: "duplicate_case", note: "same as 4821" }), { params });
    expect(res.status).toBe(200);
    expect(h.closeCaseAdministratively).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "c1" }),
      { reason: "duplicate_case", note: "same as 4821" },
    );
  });

  it("works on a case that never started a negotiation", async () => {
    // The whole reason this route is not under /negotiation/. Its two
    // siblings refuse with 409 before doing anything.
    caseIs("analyzed", null);
    const res = await POST(req(), { params });
    expect(res.status).toBe(200);
  });

  it("refuses a reason it does not know", async () => {
    const res = await POST(req({ reason: "because_i_said_so" }), { params });
    expect(res.status).toBe(400);
    expect(h.closeCaseAdministratively).not.toHaveBeenCalled();
  });

  it("refuses a provider verdict asked for through this route", async () => {
    // Those have their own routes, which check what the provider actually
    // did. Allowed through here, this would tell a client their provider
    // refused the dispute with nothing having checked that.
    for (const reason of ["provider_disputed", "provider_no_response"]) {
      const res = await POST(req({ reason }), { params });
      expect(res.status).toBe(400);
    }
    expect(h.closeCaseAdministratively).not.toHaveBeenCalled();
  });

  it("refuses a reason that needs a note without one", async () => {
    const res = await POST(req({ reason: "other" }), { params });
    expect(res.status).toBe(400);
    expect(h.closeCaseAdministratively).not.toHaveBeenCalled();
  });

  it("refuses a whitespace-only note on a reason that needs one", async () => {
    const res = await POST(req({ reason: "other", note: "   " }), { params });
    expect(res.status).toBe(400);
  });

  it("accepts that reason with a note", async () => {
    const res = await POST(req({ reason: "other", note: "wrong patient" }), { params });
    expect(res.status).toBe(200);
  });

  it("refuses a request with no body at all", async () => {
    const res = await POST(req(undefined, "not json"), { params });
    expect(res.status).toBe(400);
  });

  it("refuses a case that is already finished", async () => {
    caseIs("closed");
    const res = await POST(req(), { params });
    expect(res.status).toBe(409);
    expect(h.closeCaseAdministratively).not.toHaveBeenCalled();
  });

  it("refuses someone who is not an admin", async () => {
    h.from.mockImplementation(() => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: { role: "support" } }) }) }),
    }));
    const res = await POST(req(), { params });
    expect(res.status).toBe(403);
    expect(h.closeCaseAdministratively).not.toHaveBeenCalled();
  });

  it("refuses an admin without full access to the negotiation domain", async () => {
    h.hasFullDomainAccess.mockReturnValue(false);
    const res = await POST(req(), { params });
    expect(res.status).toBe(403);
    expect(h.closeCaseAdministratively).not.toHaveBeenCalled();
  });

  it("refuses an unauthenticated request", async () => {
    h.getUser.mockResolvedValue({ data: { user: null } });
    const res = await POST(req(), { params });
    expect(res.status).toBe(401);
  });

  it("reports an engine it could not tell, without failing the close", async () => {
    h.closeCaseAdministratively.mockResolvedValue({ closed: true, emailed: true, autopilotStopped: false });
    const res = await POST(req(), { params });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expect.objectContaining({ ok: true, autopilotStopped: false }));
  });

  it("answers 500 when the status could not be written", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.closeCaseAdministratively.mockRejectedValue(new CaseStatusUpdateError("boom"));
    const res = await POST(req(), { params });
    expect(res.status).toBe(500);
    spy.mockRestore();
  });
});
