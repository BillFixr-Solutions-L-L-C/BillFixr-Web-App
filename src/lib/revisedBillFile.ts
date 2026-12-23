// What we are willing to serve a corrected bill as.
//
// The engine stores the bill under the content type the provider's email
// carried, because a billing office that scans a statement sends a PNG or
// a JPEG as often as a PDF and a PNG served as application/pdf opens in
// nothing.
//
// That type originates in an email attachment, so it is chosen by whoever
// wrote to us. It is never echoed back. A `text/html` attachment reflected
// into a same-origin response is a stored cross-site scripting hole, and
// `image/svg+xml` is the same hole wearing an image's name -- an SVG runs
// script when a browser renders it inline. So this is an allowlist of
// types that cannot execute, and anything outside it is served as a PDF
// download rather than trusted.
const SERVABLE: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/tiff": "tiff",
  "image/bmp": "bmp",
};

export type ServedBillFile = {
  /** The Content-Type to send. Always one of the allowlisted values. */
  contentType: string;
  /** The extension the filename should carry, matching contentType. */
  extension: string;
};

/**
 * The content type and filename extension to serve a stored bill under,
 * given whatever the engine said it was.
 *
 * Unknown, missing, or non-allowlisted types fall back to PDF — which is
 * what every bill stored before images were accepted actually is, and is
 * inert for anything else.
 */
export function servedBillFile(upstreamContentType: string | null | undefined): ServedBillFile {
  // Content-Type can carry parameters ("image/jpeg; charset=binary"), and
  // the type itself is case-insensitive per RFC 9110.
  const bare = (upstreamContentType ?? "").split(";")[0]!.trim().toLowerCase();
  const extension = SERVABLE[bare];
  if (!extension) return { contentType: "application/pdf", extension: "pdf" };
  return { contentType: bare, extension };
}
