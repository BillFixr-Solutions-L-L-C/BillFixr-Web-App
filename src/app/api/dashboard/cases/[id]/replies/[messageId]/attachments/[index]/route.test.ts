import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const fetchReplyAttachment = vi.fn();
const isBackendConfigured = vi.fn();
const repairCompletionUnlock = vi.fn();

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => serverMock.client) }));
vi.mock("@/lib/automation-engine", () => ({
  fetchReplyAttachment: (...a: unknown[]) => fetchReplyAttachment(...a),
}));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: (...a: unknown[]) => isBackendConfigured(...a) }));
vi.mock("@/lib/completionUnlock", () => ({
  repairCompletionUnlock: (...a: unknown[]) => repairCompletionUnlock(...a),
}));

const { GET } = await import("./route");

const USER = { id: "user-1" };
const OWN_CASE = { id: "case-1", user_id: USER.id, negotiation_id: "neg-1" };
const params = (index = "0", messageId = "msg-1") =>
  Promise.resolve({ id: "case-1", messageId, index });
const request = (query = "") =>
  new Request(`http://localhost/api/dashboard/cases/case-1/replies/msg-1/attachments/0${query}`);

function ready(caseRow: Record<string, unknown> | null = OWN_CASE) {
  serverMock.getUser.mockResolvedValue({ data: { user: USER } });
  serverMock.queueResult("cases", { data: caseRow, error: null });
  isBackendConfigured.mockReturnValue(true);
  fetchReplyAttachment.mockResolvedValue(
    new Response("PDFBYTES", { status: 200, headers: { "Content-Type": "application/pdf" } }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  serverMock.reset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /api/dashboard/cases/[id]/replies/[messageId]/attachments/[index]", () => {
  // The itemised statement a dispute letter asks for by name. Reported
  // 2026-12-23: the screen said "The provider sent a full line-by-line
  // bill. We're auditing it" and the bill was nowhere, because the
  // engine read the file for its revised-bill check and dropped it.
  it("streams the file to the owner", async () => {
    ready();

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("PDFBYTES");
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(fetchReplyAttachment).toHaveBeenCalledWith("neg-1", "msg-1", 0);
  });

  it("serves a scanned attachment as an image", async () => {
    ready();
    fetchReplyAttachment.mockResolvedValue(
      new Response("PNGBYTES", { status: 200, headers: { "Content-Type": "image/png" } }),
    );

    const res = await GET(request(), { params: params() });

    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Disposition")).toContain(".png");
  });

  it("views inline by default and attaches when asked to download", async () => {
    ready();
    const inline = await GET(request(), { params: params() });
    expect(inline.headers.get("Content-Disposition")).toContain("inline");

    ready();
    const saved = await GET(request("?download=1"), { params: params() });
    expect(saved.headers.get("Content-Disposition")).toContain("attachment");
  });

  it("is never cached", async () => {
    ready();
    const res = await GET(request(), { params: params() });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  // --- who may read it ---------------------------------------------------

  it("returns 401 without a session", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });

    expect((await GET(request(), { params: params() })).status).toBe(401);
    expect(fetchReplyAttachment).not.toHaveBeenCalled();
  });

  it("returns 404 for a case belonging to someone else", async () => {
    // The engine trusts whoever holds the API key, so this check is the
    // only thing between one customer and another's files. Same answer
    // as "no such case": a different one would confirm it exists.
    ready({ ...OWN_CASE, user_id: "someone-else" });

    expect((await GET(request(), { params: params() })).status).toBe(404);
    expect(fetchReplyAttachment).not.toHaveBeenCalled();
  });

  it("returns 404 for a case that does not exist", async () => {
    ready(null);

    expect((await GET(request(), { params: params() })).status).toBe(404);
    expect(fetchReplyAttachment).not.toHaveBeenCalled();
  });

  it("returns 404 for a case with no negotiation", async () => {
    ready({ ...OWN_CASE, negotiation_id: null });

    expect((await GET(request(), { params: params() })).status).toBe(404);
    expect(fetchReplyAttachment).not.toHaveBeenCalled();
  });

  it("passes the signed-in user's own case id to the engine, not the caller's message", async () => {
    // The negotiation id comes from the row we just checked ownership
    // of. It is what scopes the engine's lookup, so a message id from
    // another case cannot resolve there.
    ready();

    await GET(request(), { params: params("0", "someone-elses-message") });

    expect(fetchReplyAttachment).toHaveBeenCalledWith("neg-1", "someone-elses-message", 0);
  });

  // --- the index ---------------------------------------------------------

  it.each(["-1", "1e3", "0.5", "abc", "", " 1"])(
    "refuses the index %p without troubling the engine",
    async (index) => {
      ready();

      expect((await GET(request(), { params: params(index) })).status).toBe(404);
      expect(fetchReplyAttachment).not.toHaveBeenCalled();
    },
  );

  it("accepts a later attachment on the same reply", async () => {
    // A multi-page statement arrives as several files more often than as
    // one, and only the first would be reachable if this were hardcoded.
    ready();

    const res = await GET(request(), { params: params("2") });

    expect(res.status).toBe(200);
    expect(fetchReplyAttachment).toHaveBeenCalledWith("neg-1", "msg-1", 2);
    expect(res.headers.get("Content-Disposition")).toContain("provider-attachment-3");
  });

  // --- what the engine says ----------------------------------------------

  it("returns 404 when the engine has no such attachment", async () => {
    ready();
    fetchReplyAttachment.mockResolvedValue(new Response("nope", { status: 404 }));

    expect((await GET(request(), { params: params() })).status).toBe(404);
  });

  it("reports no attachment rather than the engine's own status", async () => {
    // The engine's body can name internal paths. Only the fact of the
    // miss crosses over.
    ready();
    fetchReplyAttachment.mockResolvedValue(new Response("stack trace", { status: 500 }));

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("stack trace");
  });

  it("returns 503 when the engine is not configured", async () => {
    ready();
    isBackendConfigured.mockReturnValue(false);

    expect((await GET(request(), { params: params() })).status).toBe(503);
    expect(fetchReplyAttachment).not.toHaveBeenCalled();
  });

  it("returns 502 when the engine cannot be reached", async () => {
    ready();
    fetchReplyAttachment.mockRejectedValue(new Error("ECONNREFUSED"));

    expect((await GET(request(), { params: params() })).status).toBe(502);
  });

  // --- the type is never the sender's to choose --------------------------

  it("never serves an HTML attachment as HTML", async () => {
    // Both the type and the name come off an email attachment, so they
    // are chosen by whoever wrote to us. Reflecting text/html into a
    // same-origin response is stored cross-site scripting.
    ready();
    fetchReplyAttachment.mockResolvedValue(
      new Response("<script>alert(1)</script>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );

    const res = await GET(request(), { params: params() });

    expect(res.headers.get("Content-Type")).toBe("application/pdf");
  });

  it("never serves an SVG attachment inline", async () => {
    ready();
    fetchReplyAttachment.mockResolvedValue(
      new Response("<svg onload=\"alert(1)\"/>", {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      }),
    );

    expect((await GET(request(), { params: params() })).headers.get("Content-Type")).toBe(
      "application/pdf",
    );
  });

  it("never takes the filename from the provider", async () => {
    // The served name is ours, built from the index. The engine sanitises
    // its own header too, but this route does not depend on that.
    ready();
    fetchReplyAttachment.mockResolvedValue(
      new Response("PDFBYTES", {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": 'inline; filename="evil.html"',
        },
      }),
    );

    const res = await GET(request(), { params: params() });

    expect(res.headers.get("Content-Disposition")).toBe(
      'inline; filename="provider-attachment-1.pdf"',
    );
  });

  it("passes on the engine's refusal of a bill that is not paid for", async () => {
    ready();
    repairCompletionUnlock.mockResolvedValue(false);
    fetchReplyAttachment.mockResolvedValue(new Response("{}", { status: 402 }));

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(402);
    expect(fetchReplyAttachment).toHaveBeenCalledOnce();
  });

  it("opens it for a customer whose payment the engine never heard about", async () => {
    ready();
    repairCompletionUnlock.mockResolvedValue(true);
    fetchReplyAttachment
      .mockResolvedValueOnce(new Response("{}", { status: 402 }))
      .mockResolvedValueOnce(new Response("JPG", { status: 200, headers: { "Content-Type": "image/jpeg" } }));

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(200);
    expect(repairCompletionUnlock).toHaveBeenCalledWith("case-1", "neg-1");
  });
});
