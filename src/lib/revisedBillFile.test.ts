import { describe, it, expect } from "vitest";
import { servedBillFile } from "@/lib/revisedBillFile";

// A corrected bill arrives as an email attachment, so the content type the
// engine stores was chosen by whoever wrote to us. These tests are as much
// about what is refused as about what is served.
describe("servedBillFile", () => {
  it("serves a PDF as a PDF", () => {
    expect(servedBillFile("application/pdf")).toEqual({ contentType: "application/pdf", extension: "pdf" });
  });

  it("serves a scanned PNG as a PNG, not as a PDF", () => {
    // The reported fault: a scan served as application/pdf downloads as a
    // file that opens in nothing.
    expect(servedBillFile("image/png")).toEqual({ contentType: "image/png", extension: "png" });
  });

  it("names a JPEG .jpg rather than .jpeg", () => {
    expect(servedBillFile("image/jpeg")).toEqual({ contentType: "image/jpeg", extension: "jpg" });
    expect(servedBillFile("image/jpg")).toEqual({ contentType: "image/jpg", extension: "jpg" });
  });

  it.each(["image/webp", "image/gif", "image/tiff", "image/bmp"])("serves %s as itself", (type) => {
    expect(servedBillFile(type).contentType).toBe(type);
  });

  it("ignores Content-Type parameters", () => {
    expect(servedBillFile("image/jpeg; charset=binary")).toEqual({
      contentType: "image/jpeg",
      extension: "jpg",
    });
  });

  it("matches the type case-insensitively, as RFC 9110 requires", () => {
    expect(servedBillFile("IMAGE/PNG")).toEqual({ contentType: "image/png", extension: "png" });
  });

  it("falls back to PDF when the engine said nothing", () => {
    // Every bill stored before images were accepted is a PDF, and that is
    // what a null type means.
    expect(servedBillFile(null)).toEqual({ contentType: "application/pdf", extension: "pdf" });
    expect(servedBillFile(undefined)).toEqual({ contentType: "application/pdf", extension: "pdf" });
    expect(servedBillFile("")).toEqual({ contentType: "application/pdf", extension: "pdf" });
  });

  it("refuses to serve an HTML attachment as HTML", () => {
    // A hospital mailbox is not a trusted source. Reflecting text/html
    // into a same-origin response is stored cross-site scripting.
    expect(servedBillFile("text/html")).toEqual({ contentType: "application/pdf", extension: "pdf" });
  });

  it("refuses to serve an SVG inline", () => {
    // The same hole wearing an image's name: a browser runs script when it
    // renders an SVG inline, and the allowlist is what keeps it out.
    expect(servedBillFile("image/svg+xml")).toEqual({ contentType: "application/pdf", extension: "pdf" });
  });

  it.each(["application/javascript", "text/javascript", "application/xhtml+xml", "text/xml"])(
    "refuses %s",
    (type) => {
      expect(servedBillFile(type).contentType).toBe("application/pdf");
    },
  );

  it("never returns an extension that disagrees with its content type", () => {
    // The pair is served together -- a mismatch is a file named .pdf that
    // is not one, which is the bug being fixed, inverted.
    const byExtension: Record<string, string> = {
      pdf: "application/pdf",
      png: "image/png",
      jpg: "image/jpeg",
      webp: "image/webp",
      gif: "image/gif",
      tiff: "image/tiff",
      bmp: "image/bmp",
    };
    for (const type of ["application/pdf", "image/png", "image/webp", "image/gif", "image/tiff", "image/bmp"]) {
      const file = servedBillFile(type);
      expect(byExtension[file.extension]).toBe(file.contentType);
    }
  });
});
