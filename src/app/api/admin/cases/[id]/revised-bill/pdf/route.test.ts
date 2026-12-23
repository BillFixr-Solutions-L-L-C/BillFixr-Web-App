import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const fetchRevisedBillStaffPdf = vi.fn();
const fetchRevisedBillStaffText = vi.fn();
const isBackendConfigured = vi.fn((name: string) => name === "automation-engine");

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => serverMock.client) }));
vi.mock("@/lib/automation-engine", () => ({
  fetchRevisedBillStaffPdf: (id: string) => fetchRevisedBillStaffPdf(id),
  fetchRevisedBillStaffText: (id: string) => fetchRevisedBillStaffText(id),
}));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: (name: string) => isBackendConfigured(name) }));

const { GET } = await import("./route");

const params = Promise.resolve({ id: "case-1234abcd" });
const ADMIN = { id: "admin-1" };
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);

function request(url = "https://app.test/api/admin/cases/case-1234abcd/revised-bill/pdf") {
  return new Request(url);
}

function allowAdmin(access = "full") {
  serverMock.getUser.mockResolvedValue({ data: { user: ADMIN } });
  serverMock.queueResult("profiles", { data: { role: "admin" }, error: null });
  serverMock.rpc.mockResolvedValue({ data: access, error: null });
}

function caseWithNegotiation(negotiationId: string | null = "neg-1") {
  serverMock.queueResult("cases", { data: { id: "case-1", negotiation_id: negotiationId }, error: null });
}

function enginePdf() {
  fetchRevisedBillStaffPdf.mockResolvedValue(
    new Response(PDF, { status: 200, headers: { "Content-Type": "application/pdf" } }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  serverMock.reset();
  isBackendConfigured.mockImplementation((name: string) => name === "automation-engine");
  fetchRevisedBillStaffText.mockResolvedValue({ markdown: "", status: 404 });
});

describe("GET /api/admin/cases/[id]/revised-bill/pdf", () => {
  it("returns 401 without a session", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    expect((await GET(request(), { params })).status).toBe(401);
    expect(fetchRevisedBillStaffPdf).not.toHaveBeenCalled();
  });

  it("returns 403 for a signed-in customer", async () => {
    // This route skips the completion-fee gate. A customer reaching it
    // would be reading the bill they have not paid for.
    serverMock.getUser.mockResolvedValue({ data: { user: ADMIN } });
    serverMock.queueResult("profiles", { data: { role: "customer" }, error: null });
    expect((await GET(request(), { params })).status).toBe(403);
    expect(fetchRevisedBillStaffPdf).not.toHaveBeenCalled();
  });

  it("returns 403 for an admin with no client_data access", async () => {
    allowAdmin("none");
    expect((await GET(request(), { params })).status).toBe(403);
    expect(fetchRevisedBillStaffPdf).not.toHaveBeenCalled();
  });

  it("serves the bill to an admin with read-only client_data access", async () => {
    allowAdmin("read");
    caseWithNegotiation();
    enginePdf();

    const res = await GET(request(), { params });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe("%PDF");
    expect(fetchRevisedBillStaffPdf).toHaveBeenCalledWith("neg-1");
  });

  it("serves the bill without any completion fee being paid", async () => {
    // The whole point: nothing on this path consults payment state. The
    // team checks the corrected bill BEFORE the customer is asked to pay.
    allowAdmin();
    caseWithNegotiation();
    enginePdf();

    expect((await GET(request(), { params })).status).toBe(200);
    // The staff route, not the customer's gated one.
    expect(fetchRevisedBillStaffPdf).toHaveBeenCalledTimes(1);
  });


  it("serves a scanned image bill as an image so the team can open it", async () => {
    // Staff check the corrected bill against the agreed figure before the
    // customer is asked to pay, so a scan that will not open stops the
    // case here rather than at the customer.
    allowAdmin();
    caseWithNegotiation();
    fetchRevisedBillStaffPdf.mockResolvedValue(
      new Response("PNGBYTES", { status: 200, headers: { "Content-Type": "image/png" } }),
    );

    const res = await GET(request(), { params });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Disposition")).toContain(".png");
  });

  it("never serves an HTML attachment as HTML", async () => {
    // The type comes from a hospital's email attachment, which is not a
    // trusted source -- and this route is reachable by staff, whose
    // session is the more valuable one to steal.
    allowAdmin();
    caseWithNegotiation();
    fetchRevisedBillStaffPdf.mockResolvedValue(
      new Response("<script>alert(1)</script>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );

    const res = await GET(request(), { params });

    expect(res.headers.get("Content-Type")).toBe("application/pdf");
  });

  it("falls back to PDF when the engine sends no content type", async () => {
    allowAdmin();
    caseWithNegotiation();
    fetchRevisedBillStaffPdf.mockResolvedValue(new Response(PDF, { status: 200 }));

    const res = await GET(request(), { params });

    expect(res.headers.get("Content-Type")).toBe("application/pdf");
  });

  it("views inline by default and attaches when asked to download", async () => {
    allowAdmin();
    caseWithNegotiation();
    enginePdf();
    const inline = await GET(request(), { params });
    expect(inline.headers.get("content-disposition")).toContain("inline");

    serverMock.reset();
    allowAdmin();
    caseWithNegotiation();
    enginePdf();
    const saved = await GET(
      request("https://app.test/api/admin/cases/case-1234abcd/revised-bill/pdf?download=1"),
      { params },
    );
    expect(saved.headers.get("content-disposition")).toContain("attachment");
    expect(saved.headers.get("content-disposition")).toContain("corrected-bill-case-123.pdf");
  });

  it("is never cached", async () => {
    allowAdmin();
    caseWithNegotiation();
    enginePdf();
    expect((await GET(request(), { params })).headers.get("cache-control")).toBe("private, no-store");
  });

  it("returns 404 for a case that does not exist", async () => {
    allowAdmin();
    serverMock.queueResult("cases", { data: null, error: null });
    expect((await GET(request(), { params })).status).toBe(404);
    expect(fetchRevisedBillStaffPdf).not.toHaveBeenCalled();
  });

  it("returns 404 for a case with no negotiation", async () => {
    allowAdmin();
    caseWithNegotiation(null);
    expect((await GET(request(), { params })).status).toBe(404);
    expect(fetchRevisedBillStaffPdf).not.toHaveBeenCalled();
  });

  it("returns 503 when the engine is not configured", async () => {
    allowAdmin();
    caseWithNegotiation();
    isBackendConfigured.mockReturnValue(false);
    expect((await GET(request(), { params })).status).toBe(503);
    expect(fetchRevisedBillStaffPdf).not.toHaveBeenCalled();
  });

  it("returns 502 when the engine cannot be reached", async () => {
    allowAdmin();
    caseWithNegotiation();
    fetchRevisedBillStaffPdf.mockRejectedValue(new Error("asleep"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await GET(request(), { params })).status).toBe(502);
  });

  it("renders a corrected bill the provider emailed as text", async () => {
    // The staff copy has the same problem as the customer's: a billing
    // office that puts the statement in the body of an email leaves the
    // engine holding text, and the team has to read it to check it
    // against the agreed figure.
    allowAdmin();
    caseWithNegotiation();
    fetchRevisedBillStaffPdf.mockResolvedValue(new Response("no pdf", { status: 404 }));
    fetchRevisedBillStaffText.mockResolvedValue({
      markdown: "# Corrected Statement\n\nBalance due: **$400.00**",
      status: 200,
    });

    const res = await GET(request(), { params });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe("%PDF");
    expect(fetchRevisedBillStaffText).toHaveBeenCalledWith("neg-1");
  });

  it("reports no bill rather than the engine's own status", async () => {
    allowAdmin();
    caseWithNegotiation();
    fetchRevisedBillStaffPdf.mockResolvedValue(new Response("No PDF was received.", { status: 404 }));
    const res = await GET(request(), { params });
    expect(res.status).toBe(404);
    // The engine's body can name internal paths; only the status crosses.
    expect(await res.json()).toEqual({ error: "The corrected bill isn't available yet." });
  });
});
