import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const adminMock = createSupabaseMock();

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => adminMock.client),
}));

const { GET } = await import("./route");
const { openPixelUrl, PIXEL_GIF } = await import("@/lib/letterOpenPixel");

const CASE_ID = "11111111-1111-1111-1111-111111111111";
const SECRET = "letter-tracking-test-secret";

// The token under test is the one the sender actually produces, so a change
// to either side that breaks the pair fails here.
function validToken(caseId = CASE_ID): string {
  const url = openPixelUrl(caseId);
  if (!url) throw new Error("no pixel url");
  return url.split("/").pop()!;
}

function call(token: string) {
  return GET(new Request(`http://localhost/api/track/open/${token}`), {
    params: Promise.resolve({ token }),
  });
}

// Long enough ago to be past the scanner grace window.
const SENT_AT = new Date(Date.now() - 10 * 60_000).toISOString();

function queueCase(row: Record<string, unknown> | null) {
  adminMock.queueResult("cases", { data: row, error: null });
}

function upsertCalls() {
  return adminMock.from.mock.results
    .map((r) => r.value as { upsert?: { mock: { calls: unknown[][] } } })
    .flatMap((b) => b.upsert?.mock.calls ?? []);
}

beforeEach(() => {
  vi.clearAllMocks();
  adminMock.reset();
  process.env.LETTER_TRACKING_SECRET = SECRET;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.LETTER_TRACKING_SECRET;
});

describe("GET /api/track/open/[token]", () => {
  it("records an open and returns the image", async () => {
    queueCase({ id: CASE_ID, letter_sent_at: SENT_AT, letter_message_id: "email_abc" });

    const res = await call(validToken());

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/gif");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(PIXEL_GIF)).toBe(true);

    const [row] = upsertCalls()[0] as [Record<string, unknown>];
    expect(row).toMatchObject({
      case_id: CASE_ID,
      message_id: "email_abc",
      // The existing consumers count rows of this type; a different one
      // would record the open where nothing reads it.
      type: "email.opened",
    });
    expect(String(row.id)).toMatch(/^pixel:/);
  });

  it("never caches, so a second view is a second request", async () => {
    queueCase({ id: CASE_ID, letter_sent_at: SENT_AT, letter_message_id: null });

    const res = await call(validToken());

    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("records the open even when Resend's message id was never stored", async () => {
    queueCase({ id: CASE_ID, letter_sent_at: SENT_AT, letter_message_id: null });

    await call(validToken());

    // message_id is NOT NULL, so the row needs something; the open is still
    // worth more than the id it is missing.
    const [row] = upsertCalls()[0] as [Record<string, unknown>];
    expect(row.message_id).toBe("self-hosted-pixel");
  });

  it("writes one row a minute, so reopening is counted but refetching is not", async () => {
    queueCase({ id: CASE_ID, letter_sent_at: SENT_AT, letter_message_id: "email_abc" });
    queueCase({ id: CASE_ID, letter_sent_at: SENT_AT, letter_message_id: "email_abc" });

    await call(validToken());
    await call(validToken());

    const ids = upsertCalls().map((c) => (c[0] as { id: string }).id);
    expect(ids[0]).toBe(ids[1]);
    // Same primary key plus ignoreDuplicates: the second is a no-op rather
    // than a second open.
    expect(upsertCalls()[0][1]).toMatchObject({ onConflict: "id", ignoreDuplicates: true });
  });

  it("ignores a forged signature", async () => {
    queueCase({ id: CASE_ID, letter_sent_at: SENT_AT, letter_message_id: "email_abc" });

    const res = await call(`${CASE_ID}.000000000000000000000000`);

    expect(res.status).toBe(200);
    // Identical response to a real open: this endpoint must not say which
    // case ids exist.
    expect(res.headers.get("content-type")).toBe("image/gif");
    expect(adminMock.from).not.toHaveBeenCalled();
  });

  it("ignores a token signed with a different secret", async () => {
    const token = validToken();
    process.env.LETTER_TRACKING_SECRET = "a-different-secret";
    queueCase({ id: CASE_ID, letter_sent_at: SENT_AT, letter_message_id: "email_abc" });

    await call(token);

    expect(adminMock.from).not.toHaveBeenCalled();
  });

  it("does not throw on a token of the wrong shape", async () => {
    for (const token of ["", ".", "nonsense", `${CASE_ID}.`, "not-a-uuid.aaaaaaaaaaaaaaaaaaaaaaaa"]) {
      const res = await call(token);
      expect(res.status).toBe(200);
    }
    expect(adminMock.from).not.toHaveBeenCalled();
  });

  it("discards a hit inside the scanner grace window", async () => {
    // A receiving mail gateway fetches images as it scans the message.
    queueCase({ id: CASE_ID, letter_sent_at: new Date().toISOString(), letter_message_id: "email_abc" });

    const res = await call(validToken());

    expect(res.status).toBe(200);
    expect(upsertCalls()).toHaveLength(0);
  });

  it("records a hit just past the grace window", async () => {
    queueCase({
      id: CASE_ID,
      letter_sent_at: new Date(Date.now() - 31_000).toISOString(),
      letter_message_id: "email_abc",
    });

    await call(validToken());

    expect(upsertCalls()).toHaveLength(1);
  });

  it("records an engine letter, which leaves no letter_sent_at behind", async () => {
    // The automation engine sends on its own schedule and does not write
    // letter_sent_at. Requiring it dropped every open on an engine letter.
    queueCase({ id: CASE_ID, letter_sent_at: null, letter_message_id: null });

    await call(validToken());

    expect(upsertCalls()).toHaveLength(1);
  });

  it("still serves the image when the case has been deleted", async () => {
    queueCase(null);

    const res = await call(validToken());

    expect(res.status).toBe(200);
    expect(upsertCalls()).toHaveLength(0);
  });

  it("still serves the image when the database throws", async () => {
    const { createAdminClient } = await import("@/lib/supabase/admin");
    vi.mocked(createAdminClient).mockImplementationOnce(() => {
      throw new Error("supabase down");
    });

    const res = await call(validToken());

    // A broken image in a hospital's inbox is worse than a lost open.
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/gif");
  });

  it("serves the image but records nothing when there is no signing key", async () => {
    delete process.env.LETTER_TRACKING_SECRET;
    const saved = process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    const res = await call(`${CASE_ID}.000000000000000000000000`);

    expect(res.status).toBe(200);
    expect(adminMock.from).not.toHaveBeenCalled();
    if (saved !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = saved;
  });
});
