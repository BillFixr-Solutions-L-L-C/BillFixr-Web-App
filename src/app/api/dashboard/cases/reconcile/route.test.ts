import { describe, expect, it, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  from: vi.fn(),
  getNegotiation: vi.fn(),
  syncCaseFromNegotiation: vi.fn(),
}));
const { getUser, from, getNegotiation, syncCaseFromNegotiation } = h;

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: h.getUser }, from: h.from }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ admin: true }) }));
// AutomationEngineError and AutomationEngineTimeoutError are re-exported
// because src/lib/engineRetry.ts imports them from here to decide what a
// retryable failure is -- mocking the module away without them makes
// every error look non-retryable for the wrong reason.
vi.mock("@/lib/automation-engine", () => ({
  getNegotiation: h.getNegotiation,
  AutomationEngineError: class AutomationEngineError extends Error {},
  AutomationEngineTimeoutError: class AutomationEngineTimeoutError extends Error {},
}));
vi.mock("@/lib/caseStatusSync", () => ({ syncCaseFromNegotiation: h.syncCaseFromNegotiation }));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: () => true }));

import { GET } from "./route";

function queryReturning(rows: unknown[], error: unknown = null) {
  const q: Record<string, unknown> = {};
  for (const m of ["select", "eq", "not", "order"]) q[m] = vi.fn(() => q);
  q.limit = vi.fn(async () => ({ data: rows, error }));
  return q;
}

const CASES = [
  { id: "c1", user_id: "u1", status: "letter_sent", negotiation_id: "n1", savings_found: null, adjusted_total: null },
  { id: "c2", user_id: "u1", status: "letter_sent", negotiation_id: "n2", savings_found: null, adjusted_total: null },
];

beforeEach(() => {
  vi.clearAllMocks();
  process.env.AUTOMATION_ENGINE_RETRY_DELAY_MS = "0";
  getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
  from.mockReturnValue(queryReturning(CASES));
  getNegotiation.mockResolvedValue({ status: "IN_REVIEW" });
  syncCaseFromNegotiation.mockResolvedValue({ changed: false, reason: "no_response_yet" });
});

describe("the list reconcile", () => {
  it("refuses an anonymous caller", async () => {
    getUser.mockResolvedValue({ data: { user: null } });
    const res = await GET();
    expect(res.status).toBe(401);
    expect(getNegotiation).not.toHaveBeenCalled();
  });

  // The whole point: every case in the list, not only the one open.
  it("asks the engine about every case, not just the first", async () => {
    await GET();
    expect(getNegotiation).toHaveBeenCalledTimes(2);
    expect(getNegotiation).toHaveBeenCalledWith("n1");
    expect(getNegotiation).toHaveBeenCalledWith("n2");
  });

  it("reports the cases that actually moved", async () => {
    syncCaseFromNegotiation
      .mockResolvedValueOnce({ changed: true, from: "letter_sent", to: "response_received", emailed: true })
      .mockResolvedValueOnce({ changed: false, reason: "no_response_yet" });
    const res = await GET();
    expect(await res.json()).toMatchObject({ changed: ["c1"], checked: 2 });
  });

  // A free-tier shed on one case used to be a reason to lose the rest.
  it("keeps going when one case is unreachable", async () => {
    getNegotiation.mockRejectedValueOnce(new Error("socket hang up"));
    const res = await GET();
    const body = await res.json();
    expect(body.unreachable).toBe(1);
    expect(body.checked).toBe(1);
    expect(getNegotiation).toHaveBeenCalledTimes(2);
  });

  // Being deferred to the next load is honest; being cut off mid-case
  // by the platform loses the write.
  it("stops starting cases it cannot finish inside the budget", async () => {
    process.env.LIST_RECONCILE_BUDGET_MS = "0";
    const res = await GET();
    expect(await res.json()).toMatchObject({ deferred: 2, checked: 0 });
    expect(getNegotiation).not.toHaveBeenCalled();
    delete process.env.LIST_RECONCILE_BUDGET_MS;
  });

  it("reads its budget per call rather than binding it at import", async () => {
    process.env.LIST_RECONCILE_BUDGET_MS = "0";
    await GET();
    expect(getNegotiation).not.toHaveBeenCalled();
    delete process.env.LIST_RECONCILE_BUDGET_MS;
    await GET();
    expect(getNegotiation).toHaveBeenCalledTimes(2);
  });
});
