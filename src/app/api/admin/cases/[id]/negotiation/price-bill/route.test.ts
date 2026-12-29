import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const adminMock = createSupabaseMock();
const priceHeldBill = vi.fn();
const getDomainAccess = vi.fn();
const syncSettlementFigures = vi.fn();

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => serverMock.client) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn(() => adminMock.client) }));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: () => true }));
vi.mock("@/lib/domainAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domainAccess")>()),
  getDomainAccess: (...a: unknown[]) => getDomainAccess(...a),
}));
vi.mock("@/lib/settlementFigures", () => ({
  syncSettlementFigures: (...a: unknown[]) => syncSettlementFigures(...a),
}));
vi.mock("@/lib/automation-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automation-engine")>()),
  priceHeldBill: (...a: unknown[]) => priceHeldBill(...a),
}));

const { POST } = await import("./route");
const { AutomationEngineError } = await import("@/lib/automation-engine");

const call = (body: unknown) =>
  POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: "case-1" }),
  });

function caller({ role = "admin", access = "full" } = {}) {
  serverMock.getUser.mockResolvedValue({ data: { user: { id: "admin-1" } } });
  serverMock.queueResult("profiles", { data: { role }, error: null });
  getDomainAccess.mockResolvedValue(access);
  serverMock.queueResult("cases", { data: { id: "case-1", negotiation_id: "neg-1" }, error: null });
}

beforeEach(() => {
  vi.clearAllMocks();
  serverMock.reset();
  adminMock.reset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  priceHeldBill.mockResolvedValue({ outcome: "priced", negotiation: { id: "neg-1", settled_amount: 300 } });
});

describe("POST /api/admin/cases/[id]/negotiation/price-bill", () => {
  it("prices the bill at the balance entered and records the saving", async () => {
    caller();
    const res = await call({ amount: 300 });
    expect(await res.json()).toEqual({ outcome: "priced" });
    expect(priceHeldBill).toHaveBeenCalledWith("neg-1", 300);
    expect(syncSettlementFigures).toHaveBeenCalledOnce();
  });

  it("reads the bill again when told to", async () => {
    caller();
    priceHeldBill.mockResolvedValue({ outcome: "held", negotiation: {} });
    expect(await (await call({ amount: null })).json()).toEqual({ outcome: "held" });
    expect(priceHeldBill).toHaveBeenCalledWith("neg-1", null);
    expect(syncSettlementFigures).not.toHaveBeenCalled();
  });

  it("refuses a missing or malformed amount rather than guessing", async () => {
    for (const body of [{}, { amount: "300" }, { amount: -1 }]) {
      caller();
      expect((await call(body)).status).toBe(400);
      serverMock.reset();
    }
    expect(priceHeldBill).not.toHaveBeenCalled();
  });

  it("is for admins with full negotiation access only", async () => {
    caller({ role: "user" });
    expect((await call({ amount: 300 })).status).toBe(403);
    serverMock.reset();
    caller({ access: "view" });
    expect((await call({ amount: 300 })).status).toBe(403);
    expect(priceHeldBill).not.toHaveBeenCalled();
  });

  it("says so when nothing is being held", async () => {
    caller();
    priceHeldBill.mockRejectedValue(new AutomationEngineError("no", 409, ""));
    expect((await call({ amount: 300 })).status).toBe(409);
  });
});
