import { beforeEach, describe, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const adminMock = createSupabaseMock();
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => serverMock.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => adminMock.client }));

const { GET } = await import("./route");

const USER = { id: "user-1" };
const PARAMS = { params: Promise.resolve({ id: "doc-1" }) };

function makeRequest(download = false) {
  return new Request(`http://localhost:3000/api/dashboard/case-documents/doc-1${download ? "?download=1" : ""}`);
}

async function pdfBlob(pages = 1) {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) pdf.addPage([400, 600]);
  const bytes = await pdf.save();
  return { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}

function queueDoc(status: string) {
  serverMock.queueResult("case_documents", {
    data: {
      id: "doc-1",
      filename: "letter.pdf",
      storage_url: "user-1/case-documents/case-1/letter.pdf",
      user_id: USER.id,
      cases: { status },
    },
    error: null,
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  serverMock.reset();
  adminMock.reset();
  serverMock.getUser.mockResolvedValue({ data: { user: USER } });
  adminMock.storageDownload.mockResolvedValue({ data: await pdfBlob(), error: null });
});

describe("GET /api/dashboard/case-documents/[id]", () => {
  it("refuses an unauthenticated request", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    const res = await GET(makeRequest(), PARAMS);
    expect(res.status).toBe(401);
  });

  it("refuses a document belonging to someone else", async () => {
    serverMock.queueResult("case_documents", {
      data: { id: "doc-1", filename: "x.pdf", storage_url: "p", user_id: "someone-else", cases: { status: "paid" } },
      error: null,
    });
    const res = await GET(makeRequest(), PARAMS);
    expect(res.status).toBe(404);
  });

  it("watermarks the file while the case is still in progress", async () => {
    queueDoc("scanning");
    const plain = await (await pdfBlob()).arrayBuffer();

    const res = await GET(makeRequest(), PARAMS);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    const served = await res.arrayBuffer();
    // The mark is inside the bytes, not an overlay on the page.
    expect(served.byteLength).toBeGreaterThan(plain.byteLength);
  });

  it("serves the untouched file once the case is completed", async () => {
    queueDoc("paid");
    const plain = await (await pdfBlob()).arrayBuffer();

    const res = await GET(makeRequest(), PARAMS);

    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(plain.byteLength);
  });

  it("serves inline by default and as an attachment on request", async () => {
    queueDoc("paid");
    const inline = await GET(makeRequest(), PARAMS);
    expect(inline.headers.get("content-disposition")).toContain("inline");

    queueDoc("paid");
    adminMock.storageDownload.mockResolvedValue({ data: await pdfBlob(), error: null });
    const attached = await GET(makeRequest(true), PARAMS);
    expect(attached.headers.get("content-disposition")).toContain('attachment; filename="letter.pdf"');
  });

  it("never lets a shared cache hold the watermarked copy", async () => {
    queueDoc("scanning");
    const res = await GET(makeRequest(), PARAMS);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("404s when the stored file is gone", async () => {
    queueDoc("scanning");
    adminMock.storageDownload.mockResolvedValue({ data: null, error: { message: "not found" } });
    const res = await GET(makeRequest(), PARAMS);
    expect(res.status).toBe(404);
  });
});

// Reported 2026-12-21: viewing and downloading the new bill has to be
// gated on the success fee. The provider-emailed copy was gated by the
// engine; the identical copy staff uploaded by hand came through here,
// watermarked but free. A watermark is not a paywall.
describe("GET /api/dashboard/case-documents/[id] and the corrected bill", () => {
  function queueBill(status: string, type = "new_bill") {
    serverMock.queueResult("case_documents", {
      data: {
        id: "doc-1",
        type,
        filename: "corrected.pdf",
        storage_url: "user-1/case-documents/case-1/corrected.pdf",
        user_id: USER.id,
        case_id: "case-1",
        cases: { status },
      },
      error: null,
    });
  }
  const feeRows = (paid: boolean) =>
    serverMock.queueResult("payment_records", { data: paid ? [{ id: "pay-1" }] : [], error: null });

  it("refuses the corrected bill until the success fee is paid", async () => {
    queueBill("paid");
    feeRows(false);
    const res = await GET(makeRequest(), PARAMS);
    // 402, not 404: the document is real and the customer is entitled to
    // know it exists. What is missing is the payment.
    expect(res.status).toBe(402);
    expect(adminMock.storageDownload).not.toHaveBeenCalled();
  });

  it("refuses the download as well as the view", async () => {
    queueBill("paid");
    feeRows(false);
    const res = await GET(makeRequest(true), PARAMS);
    expect(res.status).toBe(402);
  });

  it("serves it once the fee is paid", async () => {
    queueBill("paid");
    feeRows(true);
    const res = await GET(makeRequest(), PARAMS);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
  });

  it("is not fooled by a case that merely looks finished", async () => {
    // `resolved` passes isCaseCompleted(), and a case is resolved BEFORE
    // the success fee is charged: resolved -> payment_pending -> paid ->
    // closed. Reading the status instead of the payment hands the bill
    // over one step early.
    queueBill("resolved");
    feeRows(false);
    const res = await GET(makeRequest(), PARAMS);
    expect(res.status).toBe(402);
  });

  it("treats a failed payment lookup as unpaid", async () => {
    queueBill("paid");
    serverMock.queueResult("payment_records", { data: null, error: { message: "boom" } });
    const res = await GET(makeRequest(), PARAMS);
    expect(res.status).toBe(402);
  });

  it("still serves every other document type without a fee", async () => {
    // The gate is the corrected bill alone. The acknowledgement letter and
    // the provider's response are part of working the case, not the thing
    // being sold, and locking those would be a different product.
    queueBill("scanning", "provider_response");
    const res = await GET(makeRequest(), PARAMS);
    expect(res.status).toBe(200);
  });
});
