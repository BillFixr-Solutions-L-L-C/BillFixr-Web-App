import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const adminMock = createSupabaseMock();

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => serverMock.client) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn(() => adminMock.client) }));

const addNewBillByStaff = vi.fn();
const syncCaseFromNegotiation = vi.fn();
vi.mock("@/lib/caseStatusSync", () => ({ syncCaseFromNegotiation: (...a: unknown[]) => syncCaseFromNegotiation(...a) }));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: () => true }));
vi.mock("@/lib/automation-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automation-engine")>()),
  addNewBillByStaff: (...a: unknown[]) => addNewBillByStaff(...a),
}));

const { AutomationEngineError } = await import("@/lib/automation-engine");
const { POST } = await import("./route");

const params = Promise.resolve({ id: "case-1" });
const ADMIN = { id: "admin-1" };

// The route only ever calls request.formData(), so hand it the form
// directly. Round-tripping through a real multipart Request isn't faithful
// here anyway — jsdom and undici each bring their own File class, and a
// 10MB body doesn't survive the re-parse.
function makeRequest(fields: Record<string, string | File>) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return { formData: async () => body } as unknown as Request;
}

function pdf(name = "response.pdf", size = 1000) {
  return new File(["x".repeat(size)], name, { type: "application/pdf" });
}

function allowAdmin() {
  serverMock.getUser.mockResolvedValue({ data: { user: ADMIN } });
  serverMock.queueResult("profiles", { data: { role: "admin" }, error: null });
  serverMock.rpc.mockResolvedValue({ data: "full", error: null });
}

beforeEach(() => {
  vi.clearAllMocks();
  serverMock.reset();
  adminMock.reset();
  adminMock.storageRemove.mockResolvedValue({ data: null, error: null });
});

describe("POST /api/admin/cases/[id]/documents", () => {
  it("returns 401 without a session", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    expect((await POST(makeRequest({ type: "new_bill", file: pdf() }), { params })).status).toBe(401);
  });

  it("returns 403 for a non-admin", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: ADMIN } });
    serverMock.queueResult("profiles", { data: { role: "customer" }, error: null });
    expect((await POST(makeRequest({ type: "new_bill", file: pdf() }), { params })).status).toBe(403);
  });

  it("returns 403 for an admin without full client_data access", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: ADMIN } });
    serverMock.queueResult("profiles", { data: { role: "admin" }, error: null });
    serverMock.rpc.mockResolvedValue({ data: "read_only", error: null });
    expect((await POST(makeRequest({ type: "new_bill", file: pdf() }), { params })).status).toBe(403);
  });

  it("rejects an unknown document type", async () => {
    allowAdmin();
    expect((await POST(makeRequest({ type: "original_bill", file: pdf() }), { params })).status).toBe(400);
  });

  it("rejects a disallowed file type and an oversized file", async () => {
    allowAdmin();
    const exe = new File(["xxxxxxxxxx"], "x.exe", { type: "application/x-msdownload" });
    expect((await POST(makeRequest({ type: "new_bill", file: exe }), { params })).status).toBe(400);

    allowAdmin();
    const huge = pdf("big.pdf", 10 * 1024 * 1024 + 1);
    expect((await POST(makeRequest({ type: "new_bill", file: huge }), { params })).status).toBe(400);
  });

  it("returns 404 when the case doesn't exist", async () => {
    allowAdmin();
    serverMock.queueResult("cases", { data: null, error: null });
    expect((await POST(makeRequest({ type: "provider_response", file: pdf() }), { params })).status).toBe(404);
  });

  it("uploads into the customer's own folder and records the row plus an audit entry", async () => {
    allowAdmin();
    serverMock.queueResult("cases", { data: { id: "case-1", user_id: "cust-9" }, error: null });
    adminMock.storageUpload.mockResolvedValue({ data: { path: "p" }, error: null });
    adminMock.queueResult("case_documents", { data: { id: "doc-1" }, error: null });
    serverMock.queueResult("profiles", { data: { name: "Admin Jane" }, error: null });

    const res = await POST(makeRequest({ type: "provider_response", file: pdf() }), { params });

    expect(res.status).toBe(200);
    const [path] = adminMock.storageUpload.mock.calls[0];
    expect(path).toMatch(/^cust-9\/case-documents\/case-1\//);
    expect(adminMock.from).toHaveBeenCalledWith("case_documents");
    expect(adminMock.from).toHaveBeenCalledWith("admin_activity_log");
  });

  it("removes the uploaded object if the row insert fails", async () => {
    allowAdmin();
    serverMock.queueResult("cases", { data: { id: "case-1", user_id: "cust-9" }, error: null });
    adminMock.storageUpload.mockResolvedValue({ data: { path: "p" }, error: null });
    adminMock.queueResult("case_documents", { data: null, error: { message: "insert failed" } });

    const res = await POST(makeRequest({ type: "provider_response", file: pdf() }), { params });

    expect(res.status).toBe(500);
    expect(adminMock.storageRemove).toHaveBeenCalled();
  });

  // Asked for 2026-12-31: a new bill added by hand must still be paid for
  // before the client can open it. Only the engine can take that payment.
  describe("a new bill", () => {
    const ROW = { id: "case-1", user_id: "cust-9", status: "response_received", negotiation_id: "neg-1" };

    async function upload(adjustedTotal?: string, row: Record<string, unknown> = ROW) {
      allowAdmin();
      serverMock.queueResult("cases", { data: row, error: null });
      serverMock.queueResult("profiles", { data: { name: "Admin Jane" }, error: null });
      return POST(makeRequest({ type: "new_bill", file: pdf(), ...(adjustedTotal === undefined ? {} : { adjustedTotal }) }), { params });
    }

    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      addNewBillByStaff.mockReset().mockResolvedValue({ id: "neg-1", settled_amount: 300 });
    });

    it.each([undefined, "", "abc", "-1"])("needs its balance (%s)", async (balance) => {
      expect((await upload(balance)).status).toBe(400);
      expect(addNewBillByStaff).not.toHaveBeenCalled();
    });

    it("goes to the engine, which charges for it, and not to the open documents", async () => {
      expect((await upload("300")).status).toBe(200);
      expect(addNewBillByStaff).toHaveBeenCalledWith("neg-1", expect.objectContaining({ balance: 300 }));
      expect(syncCaseFromNegotiation).toHaveBeenCalled();
      expect(adminMock.storageUpload).not.toHaveBeenCalled();
      expect(adminMock.from).not.toHaveBeenCalledWith("case_documents");
      expect(adminMock.from).toHaveBeenCalledWith("admin_activity_log");
    });

    it("passes on why the engine refused it", async () => {
      addNewBillByStaff.mockRejectedValue(
        new AutomationEngineError("failed", 409, JSON.stringify({ detail: "This is not a new bill" })),
      );
      const res = await upload("428.53");
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("This is not a new bill");
    });

    it("is not filed anywhere else when the engine is down", async () => {
      addNewBillByStaff.mockRejectedValue(new AutomationEngineError("down", 503, ""));
      expect((await upload("300")).status).toBe(502);
      expect(adminMock.storageUpload).not.toHaveBeenCalled();
    });

    it("needs a dispute to compare it with", async () => {
      expect((await upload("300", { ...ROW, negotiation_id: null })).status).toBe(409);
      expect(addNewBillByStaff).not.toHaveBeenCalled();
    });

    it("needs full access to negotiations, because it sets a fee", async () => {
      allowAdmin();
      serverMock.rpc.mockResolvedValueOnce({ data: "full", error: null }).mockResolvedValue({ data: "read_only", error: null });
      const res = await POST(makeRequest({ type: "new_bill", file: pdf(), adjustedTotal: "300" }), { params });
      expect(res.status).toBe(403);
      expect(addNewBillByStaff).not.toHaveBeenCalled();
    });
  });
});
