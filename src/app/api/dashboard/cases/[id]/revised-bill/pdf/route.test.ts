import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const fetchRevisedBillPdf = vi.fn();
const fetchRevisedBillText = vi.fn();
const isBackendConfigured = vi.fn();
const repairCompletionUnlock = vi.fn();

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => serverMock.client) }));
vi.mock("@/lib/automation-engine", () => ({
  fetchRevisedBillPdf: (...a: unknown[]) => fetchRevisedBillPdf(...a),
  fetchRevisedBillText: (...a: unknown[]) => fetchRevisedBillText(...a),
}));
vi.mock("@/lib/completionUnlock", () => ({
  repairCompletionUnlock: (...a: unknown[]) => repairCompletionUnlock(...a),
}));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: (...a: unknown[]) => isBackendConfigured(...a) }));

const { GET } = await import("./route");

const params = Promise.resolve({ id: "case-1" });
const USER = { id: "user-1" };
const OWN_CASE = { id: "case-1", user_id: USER.id, negotiation_id: "neg-1" };
const request = () => new Request("http://localhost/api/dashboard/cases/case-1/revised-bill/pdf");

function pdfReady(caseRow = OWN_CASE) {
  serverMock.getUser.mockResolvedValue({ data: { user: USER } });
  serverMock.queueResult("cases", { data: caseRow, error: null });
  isBackendConfigured.mockReturnValue(true);
  fetchRevisedBillText.mockResolvedValue({ markdown: "", status: 404 });
  repairCompletionUnlock.mockResolvedValue(false);
}

beforeEach(() => {
  vi.clearAllMocks();
  serverMock.reset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /api/dashboard/cases/[id]/revised-bill/pdf", () => {
  it("returns 401 without a session", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    expect((await GET(request(), { params })).status).toBe(401);
    expect(fetchRevisedBillPdf).not.toHaveBeenCalled();
  });

  it("will not hand one customer another customer's bill", async () => {
    // The engine trusts the API key, so this check is the only thing
    // protecting the file.
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { ...OWN_CASE, user_id: "someone-else" }, error: null });

    expect((await GET(request(), { params })).status).toBe(404);
    expect(fetchRevisedBillPdf).not.toHaveBeenCalled();
  });

  it("returns 404 when the case has no negotiation", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { ...OWN_CASE, negotiation_id: null }, error: null });

    expect((await GET(request(), { params })).status).toBe(404);
    expect(fetchRevisedBillPdf).not.toHaveBeenCalled();
  });

  it("returns 503 when the engine isn't configured", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: OWN_CASE, error: null });
    isBackendConfigured.mockReturnValue(false);

    expect((await GET(request(), { params })).status).toBe(503);
    expect(fetchRevisedBillPdf).not.toHaveBeenCalled();
  });

  it.each([
    ["says nothing", () => Promise.reject(new Error("timed out"))],
    ["is starting up", () => Promise.resolve(new Response("", { status: 503 }))],
  ])("asks once more when the engine %s", async (_what, first) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    pdfReady();
    fetchRevisedBillPdf
      .mockImplementationOnce(first)
      .mockResolvedValueOnce(new Response("bytes", { status: 200, headers: { "Content-Type": "image/jpeg" } }));

    const res = await GET(request(), { params });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("bytes");
  });

  it("does not ask twice when the engine has answered", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(new Response("", { status: 402 }));
    expect((await GET(request(), { params })).status).toBe(402);
    expect(fetchRevisedBillPdf).toHaveBeenCalledTimes(1);
  });

  it("streams the PDF for the owner", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(
      new Response("%PDF-1.4 bytes", { status: 200, headers: { "Content-Type": "application/pdf" } }),
    );

    const res = await GET(request(), { params });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Disposition")).toContain("revised-bill-case-1.pdf");
    expect(await res.text()).toBe("%PDF-1.4 bytes");
    expect(fetchRevisedBillPdf).toHaveBeenCalledWith("neg-1");
  });


  it("serves a scanned image bill as an image, not as a PDF", async () => {
    // Reported 2026-12-23. A billing office that scans a statement sends
    // a PNG as often as a PDF, and a PNG served as application/pdf
    // downloads as a file that opens in nothing.
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(
      new Response("PNGBYTES", { status: 200, headers: { "Content-Type": "image/png" } }),
    );

    const res = await GET(request(), { params });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Disposition")).toContain("revised-bill-case-1.png");
  });

  it("serves a scanned JPEG under a .jpg name", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(
      new Response("JPEGBYTES", { status: 200, headers: { "Content-Type": "image/jpeg" } }),
    );

    const res = await GET(request(), { params });

    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Content-Disposition")).toContain("revised-bill-case-1.jpg");
  });

  it("never serves an HTML attachment as HTML", async () => {
    // The type comes from an email attachment, so it is chosen by whoever
    // wrote to us. Echoing text/html into a same-origin response is
    // stored cross-site scripting.
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(
      new Response("<script>alert(1)</script>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );

    const res = await GET(request(), { params });

    expect(res.headers.get("Content-Type")).toBe("application/pdf");
  });

  it("never serves an SVG attachment inline", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(
      new Response("<svg onload=\"alert(1)\"/>", {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      }),
    );

    const res = await GET(request(), { params });

    expect(res.headers.get("Content-Type")).toBe("application/pdf");
  });

  it("falls back to PDF when the engine sends no content type", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(new Response("%PDF-1.4", { status: 200 }));

    const res = await GET(request(), { params });

    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Disposition")).toContain("revised-bill-case-1.pdf");
  });

  it("passes the engine's paywall through as a 402", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(new Response("unpaid", { status: 402 }));

    const res = await GET(request(), { params });

    expect(res.status).toBe(402);
    expect(res.headers.get("Content-Type")).toContain("application/json");
  });

  it("unlocks a bill the customer has already paid for and serves it", async () => {
    // Reported 2026-12-23: "the new bill received, and payment made but
    // still can't view the new bill". The webhook tells the engine the
    // moment the fee settles; that one call failed against an engine
    // that was redeploying, and nothing else in the system would ever
    // have unlocked the document the customer had bought.
    pdfReady();
    fetchRevisedBillPdf
      .mockResolvedValueOnce(new Response("unpaid", { status: 402 }))
      .mockResolvedValueOnce(new Response("%PDF-1.4 bytes", { status: 200 }));
    repairCompletionUnlock.mockResolvedValue(true);

    const res = await GET(request(), { params });

    expect(res.status).toBe(200);
    expect(repairCompletionUnlock).toHaveBeenCalledWith("case-1", "neg-1");
    expect(fetchRevisedBillPdf).toHaveBeenCalledTimes(2);
  });

  it("still answers 402 when there is no payment to repair from", async () => {
    // The repair is proof-driven: no settled success-fee record, no
    // unlock. Otherwise reaching this route would BE the payment.
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(new Response("unpaid", { status: 402 }));
    repairCompletionUnlock.mockResolvedValue(false);

    expect((await GET(request(), { params })).status).toBe(402);
    expect(fetchRevisedBillPdf).toHaveBeenCalledTimes(1);
  });

  it("does not try to repair anything when the engine served the bill", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(new Response("%PDF", { status: 200 }));

    await GET(request(), { params });

    expect(repairCompletionUnlock).not.toHaveBeenCalled();
  });

  it("renders a bill the provider emailed as text, with no PDF attached", async () => {
    // No attachment is not no bill. Without this the customer paid and
    // got a 404 on the one document the whole case was for.
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(new Response("no pdf", { status: 404 }));
    fetchRevisedBillText.mockResolvedValue({
      markdown: "# Corrected Statement\n\nBalance due: **$400.00**",
      status: 200,
    });

    const res = await GET(request(), { params });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe("%PDF");
    expect(fetchRevisedBillText).toHaveBeenCalledWith("neg-1");
  });

  it("saves the rendered text copy when asked to download it", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(new Response("no pdf", { status: 404 }));
    fetchRevisedBillText.mockResolvedValue({ markdown: "Balance due: $400.00", status: 200 });

    const res = await GET(
      new Request("http://localhost/api/dashboard/cases/case-1/revised-bill/pdf?download=1"),
      { params },
    );

    expect(res.headers.get("Content-Disposition")).toContain("attachment");
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("answers 404 when there is neither a PDF nor any text", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(new Response("no pdf", { status: 404 }));
    fetchRevisedBillText.mockResolvedValue({ markdown: "", status: 404 });

    expect((await GET(request(), { params })).status).toBe(404);
  });

  it("repairs the unlock and then renders the emailed bill, which is the real case", async () => {
    // Case ca38e385 hits BOTH faults in sequence and neither test above
    // covers the combination: the engine never heard about the payment
    // (402), and when it is told, there is still no PDF to serve because
    // the provider emailed the corrected figures as text. Verified
    // against production on 2026-12-23 -- 232 characters of text, no
    // attachment.
    pdfReady();
    fetchRevisedBillPdf
      .mockResolvedValueOnce(new Response("unpaid", { status: 402 }))
      .mockResolvedValueOnce(new Response("no pdf", { status: 404 }));
    repairCompletionUnlock.mockResolvedValue(true);
    fetchRevisedBillText.mockResolvedValue({
      markdown: "Hello\n\nYour corrected balance is $400.00.",
      status: 200,
    });

    const res = await GET(request(), { params });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe("%PDF");
    // The text is read only after the unlock, never instead of it.
    expect(repairCompletionUnlock).toHaveBeenCalledTimes(1);
    expect(fetchRevisedBillText).toHaveBeenCalledWith("neg-1");
  });

  it("does not read the text when the fee is still owed", async () => {
    // The 402 path must not fall through to a renderer that would hand
    // over the document the paywall is holding.
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(new Response("unpaid", { status: 402 }));
    fetchRevisedBillText.mockResolvedValue({ markdown: "the whole bill", status: 200 });

    expect((await GET(request(), { params })).status).toBe(402);
    expect(fetchRevisedBillText).not.toHaveBeenCalled();
  });

  it("does not leak the engine's error body", async () => {
    // The engine's 500 body can name internal paths; only the status
    // crosses over.
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(
      new Response("/app/data/revised_bills/neg-1.pdf missing", { status: 500 }),
    );

    const res = await GET(request(), { params });

    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("/app/data");
  });

  it("returns 502 when the engine is unreachable", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockRejectedValue(new Error("ECONNREFUSED"));

    expect((await GET(request(), { params })).status).toBe(502);
  });

  it("never caches the bill", async () => {
    pdfReady();
    fetchRevisedBillPdf.mockResolvedValue(new Response("%PDF", { status: 200 }));

    const res = await GET(request(), { params });

    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });
});
