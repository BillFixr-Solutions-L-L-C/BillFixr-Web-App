import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const getDomainAccess = vi.fn();
const isBackendConfigured = vi.fn();
const dispatchFallbackChannel = vi.fn();

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => serverMock.client) }));
vi.mock("@/lib/domainAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domainAccess")>()),
  getDomainAccess: (...a: unknown[]) => getDomainAccess(...a),
}));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: (...a: unknown[]) => isBackendConfigured(...a) }));
vi.mock("@/lib/automation-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automation-engine")>()),
  dispatchFallbackChannel: (...a: unknown[]) => dispatchFallbackChannel(...a),
}));

const { POST } = await import("./route");
const params = Promise.resolve({ id: "case-1" });

function req(body: unknown) {
  return new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) });
}

function asAdmin() {
  serverMock.getUser.mockResolvedValue({ data: { user: { id: "admin-1" } } });
  serverMock.queueResult("profiles", { data: { role: "admin" }, error: null });
  getDomainAccess.mockResolvedValue("full");
  isBackendConfigured.mockReturnValue(true);
}

beforeEach(() => {
  vi.clearAllMocks();
  serverMock.reset();
  vi.stubEnv("AUTOMATION_ENGINE_RETRY_DELAY_MS", "0");
});

describe("POST /api/admin/cases/[id]/negotiation/dispatch-fallback", () => {
  it("refuses unauthenticated callers and non-admins", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    expect((await POST(req({ channel: "efax", faxNumber: "+16155550199" }), { params })).status).toBe(401);

    serverMock.getUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    serverMock.queueResult("profiles", { data: { role: "customer" }, error: null });
    expect((await POST(req({ channel: "efax", faxNumber: "+16155550199" }), { params })).status).toBe(403);
  });

  it("validates channel and required destination", async () => {
    asAdmin();
    expect((await POST(req({ channel: "pigeon" }), { params })).status).toBe(400);

    asAdmin();
    expect((await POST(req({ channel: "efax", faxNumber: "" }), { params })).status).toBe(400);

    asAdmin();
    expect((await POST(req({ channel: "certified_mail", mailingAddress: "  " }), { params })).status).toBe(400);
  });

  it("dispatches certified mail through the engine and returns the receipt", async () => {
    asAdmin();
    serverMock.queueResult("cases", {
      data: { id: "case-1", negotiation_id: "neg-1", appeal_letter_text: "Edited dispute letter" },
      error: null,
    });
    dispatchFallbackChannel.mockResolvedValue({
      status: "success",
      receipt: { channel: "certified_mail", id: "ltr_123" },
    });

    const res = await POST(
      req({ channel: "certified_mail", mailingAddress: "100 Hospital Dr, Nashville, TN 37208" }),
      { params },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, receipt: { channel: "certified_mail", id: "ltr_123" } });
    expect(dispatchFallbackChannel).toHaveBeenCalledWith("neg-1", {
      channel: "certified_mail",
      faxNumber: undefined,
      mailingAddress: "100 Hospital Dr, Nashville, TN 37208",
      letterMarkdown: "Edited dispute letter",
    });
  });

  it("returns 503 immediately without retrying when the fallback provider is not configured", async () => {
    const { AutomationEngineError } = await import("@/lib/automation-engine");
    asAdmin();
    serverMock.queueResult("cases", {
      data: { id: "case-1", negotiation_id: "neg-1", appeal_letter_text: "Edited dispute letter" },
      error: null,
    });
    dispatchFallbackChannel.mockRejectedValue(
      new AutomationEngineError("not configured", 503, '{"detail":"e-Fax is not configured"}'),
    );

    const res = await POST(req({ channel: "efax", faxNumber: "+16155550199" }), { params });
    expect(res.status).toBe(503);
    expect(dispatchFallbackChannel).toHaveBeenCalledTimes(1);
    expect((await res.json()).error).toMatch(/PHAXIO_API_KEY/i);
  });
});
