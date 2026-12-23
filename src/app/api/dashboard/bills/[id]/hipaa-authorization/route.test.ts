import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const adminMock = createSupabaseMock();

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => serverMock.client) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn(() => adminMock.client) }));

const { GET, POST } = await import("./route");

const params = Promise.resolve({ id: "bill-1" });
const USER = { id: "user-1" };
const VALID = { patientName: "Jordan Taylor", dateOfBirth: "1984-03-02", agreed: true };

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/dashboard/bills/bill-1/hipaa-authorization", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

function owns({
  providerName = "North Valley Hospital" as string | null,
  accountNumber = "IMG12345" as string | null,
  profileName = "Jordan Taylor" as string | null,
  existing = null as Record<string, unknown> | null,
  insertError = null as { message: string } | null,
} = {}) {
  serverMock.getUser.mockResolvedValue({ data: { user: USER } });
  serverMock.queueResult("bills", {
    data: { id: "bill-1", user_id: USER.id, provider_name: providerName },
    error: null,
  });
  serverMock.queueResult("profiles", {
    data: { name: profileName, client_hospital_number: accountNumber },
    error: null,
  });
  adminMock.queueResult("hipaa_authorizations", { data: existing, error: null });
  if (insertError) adminMock.queueResult("hipaa_authorizations", { data: null, error: insertError });
}

function insertArg() {
  const builder = adminMock.from.mock.results.find(
    (r) => (r.value as { insert?: { mock: { calls: unknown[] } } }).insert?.mock.calls.length,
  )!.value as { insert: ReturnType<typeof vi.fn> };
  return builder.insert.mock.calls[0][0] as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  serverMock.reset();
  adminMock.reset();
});

describe("GET /api/dashboard/bills/[id]/hipaa-authorization", () => {
  it("refuses a bill that is not the caller's", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("bills", {
      data: { id: "bill-1", user_id: "someone-else", provider_name: "X" },
      error: null,
    });
    expect((await GET(new Request("http://localhost"), { params })).status).toBe(404);
  });

  it("refuses a signed-out caller", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    expect((await GET(new Request("http://localhost"), { params })).status).toBe(401);
  });

  it("shows the document composed from the bill and the profile", async () => {
    owns();
    const body = await (await GET(new Request("http://localhost"), { params })).json();
    expect(body.signed).toBe(false);
    expect(body.preview).toContain("North Valley Hospital");
    expect(body.preview).toContain("IMG12345");
    expect(body.preview).toContain("Jordan Taylor");
  });

  it("says what is missing rather than naming nobody in the document", async () => {
    // An authorisation with no provider authorises nothing, and one with
    // no account number cannot be matched to a bill by the office it
    // reaches. Both come from the information step, so this sends them
    // back there.
    owns({ providerName: null });
    const response = await GET(new Request("http://localhost"), { params });
    expect(response.status).toBe(409);
    expect((await response.json()).missing).toContain("providerName");
  });

  it("returns the stored text verbatim once signed, not a fresh render", async () => {
    // A copy that does not match what was signed is not a copy of the
    // authorisation. The provider name on the bill may have been edited
    // since; the document they signed did not change.
    owns({
      existing: {
        id: "auth-1",
        patient_name: "Jordan Taylor",
        patient_dob: "1984-03-02",
        signed_at: "2026-12-23T09:30:00.000Z",
        authorization_text: "THE EXACT TEXT THEY AGREED TO",
      },
    });
    const body = await (await GET(new Request("http://localhost"), { params })).json();
    expect(body.signed).toBe(true);
    expect(body.text).toBe("THE EXACT TEXT THEY AGREED TO");
    expect(body.signedAt).toBe("2026-12-23T09:30:00.000Z");
  });
});

describe("POST /api/dashboard/bills/[id]/hipaa-authorization", () => {
  it("will not sign without the agreement", async () => {
    owns();
    const response = await POST(makeRequest({ ...VALID, agreed: false }), { params });
    expect(response.status).toBe(400);
  });

  it("will not sign without a name", async () => {
    owns();
    expect((await POST(makeRequest({ ...VALID, patientName: "" }), { params })).status).toBe(400);
    expect((await POST(makeRequest({ ...VALID, patientName: "J" }), { params })).status).toBe(400);
  });

  it("will not sign without a usable date of birth", async () => {
    owns();
    expect((await POST(makeRequest({ ...VALID, dateOfBirth: "" }), { params })).status).toBe(400);
    expect((await POST(makeRequest({ ...VALID, dateOfBirth: "02/03/1984" }), { params })).status).toBe(400);
    expect((await POST(makeRequest({ ...VALID, dateOfBirth: "2999-01-01" }), { params })).status).toBe(400);
  });

  it("refuses a bill that is not the caller's", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("bills", {
      data: { id: "bill-1", user_id: "someone-else", provider_name: "X" },
      error: null,
    });
    expect((await POST(makeRequest(VALID), { params })).status).toBe(404);
  });

  it("stores the signature with the document it was given for", async () => {
    owns();
    const response = await POST(makeRequest(VALID), { params });
    expect(response.status).toBe(200);
    const row = insertArg();
    expect(row.bill_id).toBe("bill-1");
    expect(row.user_id).toBe(USER.id);
    expect(row.patient_name).toBe("Jordan Taylor");
    expect(row.patient_dob).toBe("1984-03-02");
    expect(row.provider_name).toBe("North Valley Hospital");
    expect(row.account_number).toBe("IMG12345");
    expect(String(row.authorization_text)).toContain("Signed: **Jordan Taylor**");
    expect(String(row.authorization_text)).toContain("**Date of Birth:** 03/02/1984");
  });

  it("stores the name they typed, which is the signature", async () => {
    // Not the profile name it composed the document from: somebody whose
    // legal name differs from their display name has signed the one they
    // typed.
    owns({ profileName: "Jordan Taylor" });
    await POST(makeRequest({ ...VALID, patientName: "Jordan Q. Taylor-Smith" }), { params });
    const row = insertArg();
    expect(row.patient_name).toBe("Jordan Q. Taylor-Smith");
    expect(String(row.authorization_text)).toContain("Jordan Q. Taylor-Smith");
  });

  it("composes the text itself and ignores any the browser sends", async () => {
    // The whole value of an authorisation is being able to show what was
    // authorised. A browser may say who is signing; it may not say what
    // they are signing.
    owns();
    await POST(
      makeRequest({ ...VALID, authorization_text: "I ALSO AGREE TO PAY $1,000,000", text: "likewise" }),
      { params },
    );
    const stored = String(insertArg().authorization_text);
    expect(stored).not.toContain("1,000,000");
    expect(stored).toContain("45 C.F.R. § 164.508");
  });

  it("will not sign a document that names no provider", async () => {
    owns({ accountNumber: null });
    const response = await POST(makeRequest(VALID), { params });
    expect(response.status).toBe(409);
    expect((await response.json()).missing).toContain("accountNumber");
  });

  it("treats a second submit as the same authorisation, not a second one", async () => {
    owns({
      existing: {
        id: "auth-1",
        patient_name: "Jordan Taylor",
        patient_dob: "1984-03-02",
        signed_at: "2026-12-23T09:30:00.000Z",
        authorization_text: "already signed",
      },
    });
    const body = await (await POST(makeRequest(VALID), { params })).json();
    expect(body).toMatchObject({ signed: true, alreadySigned: true });
    expect(adminMock.from.mock.results.some((r) => (r.value as { insert?: { mock: { calls: unknown[] } } }).insert?.mock.calls.length)).toBe(false);
  });

  it("reports a write that genuinely failed", async () => {
    owns({ insertError: { message: "connection reset" } });
    // The unique index is the authority on "already signed", so a failed
    // insert re-reads before concluding anything.
    adminMock.queueResult("hipaa_authorizations", { data: null, error: null });
    const response = await POST(makeRequest(VALID), { params });
    expect(response.status).toBe(500);
  });
});
