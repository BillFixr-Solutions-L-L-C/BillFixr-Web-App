import crypto from "crypto";

// Open tracking without Resend's tracking subdomain.
//
// Resend's own pixel is hosted on `track.billfixr.com`, which needs a CNAME
// in a zone BillFixr does not control -- the registrar's panel has refused
// the record (see DNS-RECORD-TO-ADD.md), and the domain has been sitting at
// partially_failed because of it. The pixel does not have to live there:
// both senders build their own HTML body, so BillFixr can serve the image
// from the domain it already owns and runs the app on.
//
// The URL carries the case id, which the customer can already read out of
// their own dashboard URL, so it is signed. Without a signature anyone who
// knew a case id could write opens into someone else's case history.
//
// What this does not fix: a pixel on our domain is blocked by a mail client
// that refuses remote images exactly as Resend's is, and fetched by
// scanners that are not readers. It removes the DNS dependency, not the
// unreliability of the signal. See summarizeLetterEvents in
// ./letterTracking for how the events are read back.

export const PIXEL_PATH = "/api/track/open";

// www, not the apex: billfixr.com 308-redirects to www, and an email client
// that declines to follow a redirect for an image would drop the open.
const ORIGIN = "https://www.billfixr.com";

// A dedicated secret is the right key here, but the pixel must work on the
// deployment as it stands today rather than waiting on a new Vercel
// variable, so it falls back to a secret that is already server-only.
// Rotating whichever one is in use invalidates the pixels in letters
// already sent: those stop recording opens, which is a tracking gap and
// never a correctness problem.
function signingKey(): string | null {
  return process.env.LETTER_TRACKING_SECRET ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? null;
}

const SIGNATURE_LENGTH = 24;

const CASE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sign(caseId: string, key: string): string {
  return crypto.createHmac("sha256", key).update(`letter-open:${caseId}`).digest("hex").slice(0, SIGNATURE_LENGTH);
}

/**
 * The absolute pixel URL to embed in a letter, or null when there is no key
 * to sign with -- in which case the letter goes out with no pixel at all,
 * rather than one that can never be verified.
 */
export function openPixelUrl(caseId: string): string | null {
  // The verifier only accepts a case id of this shape, so emitting a token
  // for anything else would put a pixel in a letter that can never record
  // an open. Fail here, where it is visible, rather than there.
  if (!CASE_ID_PATTERN.test(caseId)) {
    console.error("Refusing to build a letter open pixel for a case id that is not a uuid");
    return null;
  }

  const key = signingKey();
  if (!key) {
    console.error("Letter open tracking is unconfigured: no LETTER_TRACKING_SECRET or service role key");
    return null;
  }
  return `${ORIGIN}${PIXEL_PATH}/${caseId}.${sign(caseId, key)}`;
}

/**
 * The case id a token vouches for, or null if it does not verify. Length is
 * checked before timingSafeEqual, which throws on a length mismatch.
 */
export function verifyOpenPixelToken(token: string): string | null {
  const key = signingKey();
  if (!key) return null;

  const separator = token.lastIndexOf(".");
  if (separator <= 0) return null;
  const caseId = token.slice(0, separator);
  const signature = token.slice(separator + 1);

  if (!CASE_ID_PATTERN.test(caseId)) return null;
  if (signature.length !== SIGNATURE_LENGTH) return null;

  const expected = sign(caseId, key);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return caseId;
}

// The smallest valid GIF: 1x1, transparent.
export const PIXEL_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

export const PIXEL_HEADERS = {
  "Content-Type": "image/gif",
  "Content-Length": String(PIXEL_GIF.length),
  // Every open has to reach the server, and a cached image reaches nobody.
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
} as const;

// A mail gateway that scans images fetches them the moment the message
// arrives, which is not a human opening the letter. Hits inside this window
// after the letter was sent are discarded. It cannot separate a scanner
// from a genuine reader later on -- nothing can -- so an open remains
// evidence that something fetched the image, not that anyone read it.
export const SCANNER_GRACE_MS = 30_000;

// One row a minute at most. A mail client refetches the image every time
// the message is reopened, and those are real repeat opens worth counting,
// but a single viewing should not become a dozen rows.
export function openEventId(caseId: string, at: Date): string {
  return `pixel:${caseId}:${Math.floor(at.getTime() / 60_000)}`;
}
