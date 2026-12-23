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

async function pdfBytes(pages = 1): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) pdf.addPage([400, 600]);
  return pdf.save();
}

// A stand-in for the Supabase storage blob, over bytes the test keeps a
// handle on. Comparing the response against a SEPARATELY generated PDF
// is what this replaced, and it was flaky: pdf-lib writes a creation
// timestamp into a Flate-compressed object stream, so two documents made
// a second apart are 576 and 577 bytes. It passed locally and on two CI
// runs before failing on a third (#108). The claim was never about size
// anyway -- an unmarked document is byte-identical to the one we were
// handed, which is both exact and what the route actually promises.
function blobOf(bytes: Uint8Array) {
  return {
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

async function pdfBlob(pages = 1) {
  return blobOf(await pdfBytes(pages));
}

// Feeds the route a known document and hands back exactly what it served.
async function serveDoc(status: string, pages = 1) {
  queueDoc(status);
  const source = await pdfBytes(pages);
  adminMock.storageDownload.mockResolvedValue({ data: blobOf(source), error: null });
  const res = await GET(makeRequest(), PARAMS);
  expect(res.status).toBe(200);
  return { res, source, served: new Uint8Array(await res.arrayBuffer()) };
}

function isByteIdentical(served: Uint8Array, source: Uint8Array) {
  return Buffer.from(served).equals(Buffer.from(source));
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
    const { res, source, served } = await serveDoc("scanning");

    expect(res.headers.get("content-type")).toBe("application/pdf");
    // The mark is inside the bytes, not an overlay on the page.
    expect(isByteIdentical(served, source)).toBe(false);
    expect(served.byteLength).toBeGreaterThan(source.byteLength);
  });

  it("serves the untouched file once the case is completed", async () => {
    const { source, served } = await serveDoc("paid");
    // Byte-identical, not merely the same length: the route's unmarked
    // branch hands back the bytes it was given, and that is the promise.
    expect(isByteIdentical(served, source)).toBe(true);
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
    // `resolved`, because that is the state the whole gate exists for: a
    // reduction agreed and the fee still outstanding.
    queueBill("resolved");
    feeRows(false);
    const res = await GET(makeRequest(), PARAMS);
    // 402, not 404: the document is real and the customer is entitled to
    // know it exists. What is missing is the payment.
    expect(res.status).toBe(402);
    expect(adminMock.storageDownload).not.toHaveBeenCalled();
  });

  it("refuses the download as well as the view", async () => {
    queueBill("resolved");
    feeRows(false);
    const res = await GET(makeRequest(true), PARAMS);
    expect(res.status).toBe(402);
  });

  it("serves it once the fee is paid", async () => {
    queueBill("resolved");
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
    queueBill("resolved");
    serverMock.queueResult("payment_records", { data: null, error: { message: "boom" } });
    const res = await GET(makeRequest(), PARAMS);
    expect(res.status).toBe(402);
  });

  it("needs no payment lookup at all on a case marked paid", async () => {
    // The status already settles it, so the extra query is not asked.
    queueBill("paid");
    const res = await GET(makeRequest(), PARAMS);
    expect(res.status).toBe(200);
  });

  it("releases it on a case that ended owing nothing", async () => {
    // A no-response or administrative close charges no fee ever, and its
    // email promises the record outright. Gating the bill on a payment
    // that will never be taken would withhold it forever.
    queueBill("closed");
    const res = await GET(makeRequest(), PARAMS);
    expect(res.status).toBe(200);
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

// The watermark used to come off at `isCaseCompleted()`, which counts
// `resolved` -- a case with an agreed reduction and the success fee still
// outstanding. Every document on such a case was served unmarked.
describe("GET /api/dashboard/case-documents/[id] and when the mark comes off", () => {
  it("still marks a resolved case, where the fee is not yet paid", async () => {
    const { served, source } = await serveDoc("resolved");
    expect(isByteIdentical(served, source)).toBe(false);
    expect(served.byteLength).toBeGreaterThan(source.byteLength);
  });

  it("marks a case waiting on that payment", async () => {
    const { served, source } = await serveDoc("payment_pending");
    expect(isByteIdentical(served, source)).toBe(false);
    expect(served.byteLength).toBeGreaterThan(source.byteLength);
  });

  it("stops marking once the fee is paid", async () => {
    const { served, source } = await serveDoc("paid");
    expect(isByteIdentical(served, source)).toBe(true);
  });

  it("stops marking on an ending that charges no fee", async () => {
    // "Your full documented record is on your dashboard... yours to
    // download and keep" is what those emails promise, and a watermark
    // across it would make that promise worth less than it says.
    for (const status of ["closed", "closed_no_errors"]) {
      const { served, source } = await serveDoc(status);
      expect(isByteIdentical(served, source)).toBe(true);
    }
  });
});
