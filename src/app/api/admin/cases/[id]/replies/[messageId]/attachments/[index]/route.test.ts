import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  from: vi.fn(),
  getDomainAccess: vi.fn(),
  hasDomainAccess: vi.fn(),
  fetchReplyAttachmentForStaff: vi.fn(),
  isBackendConfigured: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: h.getUser }, from: h.from }),
}));
vi.mock("@/lib/domainAccess", () => ({
  getDomainAccess: h.getDomainAccess,
  hasDomainAccess: h.hasDomainAccess,
}));
vi.mock("@/lib/automation-engine", () => ({
  fetchReplyAttachmentForStaff: (...a: unknown[]) => h.fetchReplyAttachmentForStaff(...a),
}));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: (...a: unknown[]) => h.isBackendConfigured(...a) }));

import { GET } from "./route";

const params = (index = "0", messageId = "msg-1") => Promise.resolve({ id: "case-1", messageId, index });
const request = (query = "") =>
  new Request(`http://test/api/admin/cases/case-1/replies/msg-1/attachments/0${query}`);

function rows({ role = "admin", negotiationId = "neg-1" as string | null, caseRow = true } = {}) {
  h.from.mockImplementation((table: string) => ({
    select: () => ({
      eq: () => ({
        single: async () =>
          table === "profiles"
            ? { data: { role } }
            : { data: caseRow ? { id: "case-1", negotiation_id: negotiationId } : null },
      }),
    }),
  }));
}

function ready(opts: Parameters<typeof rows>[0] = {}) {
  h.getUser.mockResolvedValue({ data: { user: { id: "staff-1" } } });
  rows(opts);
  h.getDomainAccess.mockResolvedValue("full");
  h.hasDomainAccess.mockReturnValue(true);
  h.isBackendConfigured.mockReturnValue(true);
  h.fetchReplyAttachmentForStaff.mockResolvedValue(
    new Response("PDFBYTES", { status: 200, headers: { "Content-Type": "application/pdf" } }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /api/admin/cases/[id]/replies/[messageId]/attachments/[index]", () => {
  // Staff read the itemised statement to do the job the case screen
  // claims is being done -- "The provider sent a full line-by-line bill.
  // We're auditing it" is unverifiable without the bill.
  it("streams the file to staff", async () => {
    ready();

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("PDFBYTES");
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(h.fetchReplyAttachmentForStaff).toHaveBeenCalledWith("neg-1", "msg-1", 0);
  });

  it("serves a scan under its own type, not as a PDF", async () => {
    ready();
    h.fetchReplyAttachmentForStaff.mockResolvedValue(
      new Response("PNG", { status: 200, headers: { "Content-Type": "image/png" } }),
    );

    const res = await GET(request(), { params: params() });

    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Disposition")).toContain(".png");
  });

  it("views inline by default and attaches on download", async () => {
    ready();
    expect((await GET(request(), { params: params() })).headers.get("Content-Disposition")).toContain("inline");
    expect(
      (await GET(request("?download=1"), { params: params() })).headers.get("Content-Disposition"),
    ).toContain("attachment");
  });

  it("never reflects a type the sender chose", async () => {
    // The type comes off an email attachment, and staff open it in the
    // same session that holds their admin cookie. text/html here is
    // stored XSS aimed at the most privileged reader in the product.
    ready();
    h.fetchReplyAttachmentForStaff.mockResolvedValue(
      new Response("<script>x</script>", { status: 200, headers: { "Content-Type": "text/html" } }),
    );

    const res = await GET(request(), { params: params() });

    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Type")).not.toContain("html");
  });

  it("never echoes a filename the sender chose", async () => {
    ready();
    h.fetchReplyAttachmentForStaff.mockResolvedValue(
      new Response("x", {
        status: 200,
        headers: { "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="../../etc/passwd"' },
      }),
    );

    const res = await GET(request(), { params: params() });

    expect(res.headers.get("Content-Disposition")).toBe(
      'inline; filename="provider-attachment-1.pdf"',
    );
  });

  it("refuses anyone who is not signed in", async () => {
    ready();
    h.getUser.mockResolvedValue({ data: { user: null } });
    expect((await GET(request(), { params: params() })).status).toBe(401);
    expect(h.fetchReplyAttachmentForStaff).not.toHaveBeenCalled();
  });

  it("refuses a signed-in customer", async () => {
    // This route skips the ownership check the customer's route makes,
    // so the role check is the only thing standing between a customer
    // and every other customer's files.
    ready({ role: "user" });
    expect((await GET(request(), { params: params() })).status).toBe(403);
    expect(h.fetchReplyAttachmentForStaff).not.toHaveBeenCalled();
  });

  it("refuses an admin without client data access", async () => {
    ready();
    h.hasDomainAccess.mockReturnValue(false);
    expect((await GET(request(), { params: params() })).status).toBe(403);
    expect(h.fetchReplyAttachmentForStaff).not.toHaveBeenCalled();
  });

  it("answers 404 for a case that does not exist or has no negotiation", async () => {
    ready({ caseRow: false });
    expect((await GET(request(), { params: params() })).status).toBe(404);
    ready({ negotiationId: null });
    expect((await GET(request(), { params: params() })).status).toBe(404);
    expect(h.fetchReplyAttachmentForStaff).not.toHaveBeenCalled();
  });

  it("rejects an index that is not a plain position", async () => {
    // Number() reads "1e3" as 1000, " 1" as 1 and "" as 0, and
    // Number.isInteger says yes to all three -- so an empty or padded
    // URL segment would resolve to a real attachment.
    for (const index of ["", " 1", "1e3", "-1", "1.5", "0x1", "abc", "١"]) {
      ready();
      const res = await GET(request(), { params: params(index) });
      expect(res.status, index).toBe(404);
      expect(h.fetchReplyAttachmentForStaff, index).not.toHaveBeenCalled();
    }
  });

  it("accepts a later position", async () => {
    ready();
    const res = await GET(request(), { params: params("3") });
    expect(res.status).toBe(200);
    expect(h.fetchReplyAttachmentForStaff).toHaveBeenCalledWith("neg-1", "msg-1", 3);
    expect(res.headers.get("Content-Disposition")).toContain("provider-attachment-4.pdf");
  });

  it("says the service is down rather than pretending the file is gone", async () => {
    ready();
    h.isBackendConfigured.mockReturnValue(false);
    expect((await GET(request(), { params: params() })).status).toBe(503);

    ready();
    h.fetchReplyAttachmentForStaff.mockRejectedValue(new Error("ECONNREFUSED"));
    expect((await GET(request(), { params: params() })).status).toBe(502);
  });

  it("flattens any engine refusal to 404", async () => {
    for (const status of [404, 403, 500]) {
      ready();
      h.fetchReplyAttachmentForStaff.mockResolvedValue(new Response("no", { status }));
      expect((await GET(request(), { params: params() })).status, String(status)).toBe(404);
    }
  });

  it("never lets a browser keep the file", async () => {
    ready();
    const res = await GET(request(), { params: params() });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });
});
