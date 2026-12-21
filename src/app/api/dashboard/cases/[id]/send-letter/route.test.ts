import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const adminMock = createSupabaseMock();
const sendEmail = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => serverMock.client),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => adminMock.client),
}));
vi.mock("@/lib/email", () => ({ sendEmail }));

const { POST } = await import("./route");

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/dashboard/cases/case-1/send-letter", {
    method: "POST",
    body: JSON.stringify(body),
  });
}
const params = Promise.resolve({ id: "case-1" });
const USER = { id: "user-1" };
const OWN_CASE = {
  id: "case-1",
  user_id: USER.id,
  bill_id: "bill-1",
  status: "awaiting_response",
  appeal_letter_text: "Dear Billing,\n\n**Please** review.",
  letter_sent_at: null,
};

function happyPath({ status = "awaiting_response", claimed = [{ id: "case-1" }] } = {}) {
  serverMock.getUser.mockResolvedValue({ data: { user: USER } });
  serverMock.queueResult("cases", { data: { ...OWN_CASE, status }, error: null });
  serverMock.queueResult("payment_records", { data: { id: "pay-1" }, error: null });
  serverMock.queueResult("profiles", { data: { name: "Jane", email: "jane@example.com" }, error: null });
  adminMock.queueResult("cases", { data: claimed, error: null });
  // What Resend actually returns. It used to be `{}` here, which quietly
  // skipped the letter_message_id write — the one thing that lets the
  // tracking webhook match an event back to this case.
  sendEmail.mockResolvedValue({ id: "email_abc" });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("POST /api/dashboard/cases/[id]/send-letter", () => {
  it("rejects a missing or malformed provider email", async () => {
    expect((await POST(makeRequest({}), { params })).status).toBe(400);
    expect((await POST(makeRequest({ providerEmail: "not-an-email" }), { params })).status).toBe(400);
  });

  it("returns 401 without a session", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    expect((await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params })).status).toBe(401);
  });

  it("returns 404 for someone else's case", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { ...OWN_CASE, user_id: "other" }, error: null });
    expect((await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params })).status).toBe(404);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("returns 409 when the letter was already sent", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { ...OWN_CASE, letter_sent_at: "2026-09-28T10:00:00Z" }, error: null });
    expect((await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params })).status).toBe(409);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("returns 409 when there is no letter yet", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { ...OWN_CASE, appeal_letter_text: null }, error: null });
    expect((await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params })).status).toBe(409);
  });

  it("returns 402 when the commitment fee hasn't been paid", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: OWN_CASE, error: null });
    serverMock.queueResult("payment_records", { data: null, error: null });
    const res = await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params });
    expect(res.status).toBe(402);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("emails the provider with the customer as reply-to, and escapes the letter", async () => {
    happyPath();
    const res = await POST(
      makeRequest({ providerEmail: " billing@hospital.com ", text: "Hi <script>x</script> **bold**" }),
      { params },
    );

    expect(res.status).toBe(200);
    const call = sendEmail.mock.calls[0][0];
    expect(call.to).toBe("billing@hospital.com");
    expect(call.replyTo).toBe("jane@example.com");
    expect(call.html).toContain("&lt;script&gt;");
    expect(call.html).not.toContain("<script>");
    expect(call.html).toContain("<strong>bold</strong>");
  });

  it("embeds the open pixel, served from our own domain", async () => {
    // Resend's pixel needs a CNAME on track.billfixr.com, which the
    // registrar's panel has refused. This one needs no DNS at all.
    process.env.LETTER_TRACKING_SECRET = "send-letter-test-secret";
    const uuid = "11111111-1111-1111-1111-111111111111";
    happyPath();
    serverMock.reset();
    adminMock.reset();
    serverMock.getUser.mockResolvedValue({ data: { user: USER } });
    serverMock.queueResult("cases", { data: { ...OWN_CASE, id: uuid }, error: null });
    serverMock.queueResult("payment_records", { data: { id: "pay-1" }, error: null });
    serverMock.queueResult("profiles", { data: { name: "Jane", email: "jane@example.com" }, error: null });
    adminMock.queueResult("cases", { data: [{ id: uuid }], error: null });

    await POST(makeRequest({ providerEmail: "billing@hospital.org" }), {
      params: Promise.resolve({ id: uuid }),
    });

    const { html } = sendEmail.mock.calls[0][0];
    expect(html).toContain(`https://www.billfixr.com/api/track/open/${uuid}.`);
    expect(html).toContain('width="1" height="1"');
    // www, not the apex: the apex 308s to www and an image that is not
    // followed through a redirect records nothing.
    expect(html).not.toContain("https://billfixr.com/api/track");
    delete process.env.LETTER_TRACKING_SECRET;
  });

  it("omits the pixel when the case id is not one the verifier would accept", async () => {
    // The pixel route only trusts a uuid, so a token built from anything
    // else is a pixel that can never record an open. Better none at all.
    process.env.LETTER_TRACKING_SECRET = "send-letter-test-secret";
    vi.spyOn(console, "error").mockImplementation(() => {});
    happyPath();

    await POST(makeRequest({ providerEmail: "billing@hospital.org" }), { params });

    const { html } = sendEmail.mock.calls[0][0];
    expect(html).not.toContain("/api/track/open/");
    delete process.env.LETTER_TRACKING_SECRET;
  });

  it("sends the letter without a pixel rather than an unverifiable one", async () => {
    // No signing key: a pixel whose token cannot be verified would only
    // ever log a rejection, so the letter is better off without it.
    const savedKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.LETTER_TRACKING_SECRET;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    vi.spyOn(console, "error").mockImplementation(() => {});
    happyPath();

    const res = await POST(makeRequest({ providerEmail: "billing@hospital.org" }), { params });

    expect(res.status).toBe(200);
    const { html } = sendEmail.mock.calls[0][0];
    expect(html).not.toContain("/api/track/open/");
    expect(html).toContain("Please");
    if (savedKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = savedKey;
  });

  it("stores the Resend message id so a tracking event can be matched to the case", async () => {
    happyPath();
    adminMock.queueResult("cases", { data: null, error: null });

    const res = await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params });

    expect(res.status).toBe(200);
    // Without this the open count on Active Case can never be anything but
    // zero, because the webhook has nothing to join on.
    const idWrite = adminMock.from.mock.results[1].value.update;
    expect(idWrite).toHaveBeenCalledWith({ letter_message_id: "email_abc" });
  });

  it("still reports the letter as sent if Resend returns no id", async () => {
    happyPath();
    sendEmail.mockResolvedValue({});

    const res = await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params });

    // The letter did go out; losing tracking is not worth failing on.
    expect(res.status).toBe(200);
    expect(adminMock.from).toHaveBeenCalledTimes(1);
  });

  it("leaves a case that is already awaiting a response at that status", async () => {
    happyPath({ status: "awaiting_response" });
    adminMock.queueResult("cases", { data: null, error: null });
    const res = await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params });
    expect(res.status).toBe(200);
    // The claim and the message id, and no status change.
    expect(adminMock.from).toHaveBeenCalledTimes(2);
  });

  it("moves a scanning case to awaiting_response only after the email has gone out", async () => {
    happyPath({ status: "scanning" });
    adminMock.queueResult("cases", { data: null, error: null });
    adminMock.queueResult("cases", { data: null, error: null });
    const res = await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params });
    expect(res.status).toBe(200);
    // Claim, message id, status.
    expect(adminMock.from).toHaveBeenCalledTimes(3);
    const statusWrite = adminMock.from.mock.invocationCallOrder[2];
    expect(sendEmail.mock.invocationCallOrder[0]).toBeLessThan(statusWrite);
    expect(adminMock.from.mock.results[2].value.update).toHaveBeenCalledWith({ status: "awaiting_response" });
  });

  it("rolls the claim back and returns 502 when the email fails", async () => {
    happyPath();
    sendEmail.mockRejectedValue(new Error("resend down"));
    adminMock.queueResult("cases", { data: null, error: null });

    const res = await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params });

    expect(res.status).toBe(502);
    // claim + rollback
    expect(adminMock.from).toHaveBeenCalledTimes(2);
  });

  it("returns 409 and sends nothing when another request already claimed the send", async () => {
    happyPath({ claimed: [] });
    const res = await POST(makeRequest({ providerEmail: "billing@hospital.com" }), { params });
    expect(res.status).toBe(409);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
