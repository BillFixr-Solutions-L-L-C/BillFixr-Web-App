import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const adminMock = createSupabaseMock();
const sendEmail = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => adminMock.client),
}));
vi.mock("@/lib/email", () => ({ sendEmail }));

const { GET } = await import("./route");

function makeRequest(secret?: string) {
  return new Request("http://localhost/api/cron/follow-ups", {
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
  });
}

const REAL_SECRET = "test-cron-secret";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CRON_SECRET", REAL_SECRET);
});

describe("GET /api/cron/follow-ups", () => {
  it("rejects a request with no bearer token", async () => {
    const res = await GET(makeRequest());
    expect(res.status).toBe(401);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("rejects a request with the wrong secret", async () => {
    const res = await GET(makeRequest("wrong-secret"));
    expect(res.status).toBe(401);
  });

  it("sends nothing and reports zero processed when no follow-ups are due", async () => {
    adminMock.queueResult("follow_ups", { data: [], error: null });
    const res = await GET(makeRequest(REAL_SECRET));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: 0, sent: 0 });
  });

  it("sends an email for each due follow-up and marks it sent", async () => {
    adminMock.queueResult("follow_ups", {
      data: [
        {
          id: "fu-1",
          cases: { bills: { filename: "hospital-bill.pdf" }, profiles: { name: "Jane Doe", email: "jane@example.com" } },
        },
      ],
      error: null,
    });
    sendEmail.mockResolvedValue({ id: "email-1" });
    adminMock.queueResult("follow_ups", { data: null, error: null }); // the .update({sent:true}) call

    const res = await GET(makeRequest(REAL_SECRET));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: 1, sent: 1 });
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "jane@example.com", subject: expect.stringContaining("BillFixr") }),
    );
  });

  it("skips a follow-up whose case has no profile email, without crashing", async () => {
    adminMock.queueResult("follow_ups", {
      data: [{ id: "fu-1", cases: { bills: null, profiles: null } }],
      error: null,
    });

    const res = await GET(makeRequest(REAL_SECRET));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: 1, sent: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("leaves sent=false and keeps going when an individual send throws", async () => {
    adminMock.queueResult("follow_ups", {
      data: [
        { id: "fu-1", cases: { bills: null, profiles: { name: "A", email: "a@example.com" } } },
        { id: "fu-2", cases: { bills: null, profiles: { name: "B", email: "b@example.com" } } },
      ],
      error: null,
    });
    sendEmail.mockRejectedValueOnce(new Error("resend down")).mockResolvedValueOnce({ id: "email-2" });
    adminMock.queueResult("follow_ups", { data: null, error: null });

    const res = await GET(makeRequest(REAL_SECRET));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: 2, sent: 1 });
  });

  it("skips sending waiting nudges for cases that already received a response or completed", async () => {
    adminMock.queueResult("follow_ups", {
      data: [
        { id: "fu-done", cases: { status: "response_received", bills: { filename: "b.pdf" }, profiles: { name: "Ada", email: "ada@example.com" } } },
      ],
      error: null,
    });
    adminMock.queueResult("follow_ups", { data: null, error: null });

    const res = await GET(makeRequest(REAL_SECRET));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: 1, sent: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe("the re-engagement nudge", () => {
  // Asked for 2026-12-18: email people who registered and never used the
  // service, at about a month and again at about three.
  //
  // The audience is much narrower than "never created a case". On the day
  // this was written 593 of 600 accounts fitted that description, but 555
  // of them had never confirmed an address or signed in even once. Mailing
  // the larger number would have been a bulk send from billfixr.com to
  // addresses nobody has proved exist -- the same domain the hospital
  // appeal letters go out on.

  function dormant(overrides: Record<string, unknown> = {}) {
    return {
      id: "user-1",
      email: "dormant@example.com",
      name: "Sam Dormant",
      created_at: new Date(Date.now() - 40 * 86_400_000).toISOString(),
      communication_language: "en",
      reengagement_opted_out: false,
      ...overrides,
    };
  }

  /** No follow-ups due; one dormant profile; nothing used; nothing sent. */
  function onlyADormantAccount(profile = dormant(), confirmed = true) {
    adminMock.queueResult("follow_ups", { data: [], error: null });
    adminMock.queueResult("profiles", { data: [profile], error: null });
    adminMock.queueResult("cases", { data: [], error: null });
    adminMock.queueResult("bills", { data: [], error: null });
    adminMock.queueResult("reengagement_sends", { data: [], error: null });
    adminMock.getUserById.mockResolvedValue({
      data: { user: { email_confirmed_at: confirmed ? new Date().toISOString() : null } },
      error: null,
    });
  }

  beforeEach(() => {
    vi.stubEnv("EMAIL_LINK_SECRET", "test-link-secret");
  });

  it("mails a confirmed account that registered a month ago and never uploaded", async () => {
    onlyADormantAccount();

    const body = await (await GET(makeRequest(REAL_SECRET))).json();

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].to).toBe("dormant@example.com");
    expect(body.nudges).toMatchObject({ sent: 1, failed: 0 });
  });

  it("never mails an address nobody confirmed", async () => {
    // The 555. This is the assertion the whole feature hangs on.
    onlyADormantAccount(dormant(), false);

    const body = await (await GET(makeRequest(REAL_SECRET))).json();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(body.nudges).toMatchObject({ sent: 0 });
  });

  it("carries a working unsubscribe link", async () => {
    // Promotional mail, unlike everything else this product sends. Without
    // an opt-out the recipient's only option is the spam button, which
    // costs the letter-sending domain far more.
    onlyADormantAccount();

    await GET(makeRequest(REAL_SECRET));

    const html = sendEmail.mock.calls[0][0].html as string;
    expect(html).toContain("/api/email/unsubscribe");
    expect(html).toMatch(/u=user-1/);
    expect(html).toMatch(/Stop receiving these emails/i);
  });

  it("writes the send down before mailing, so two runs cannot both send", async () => {
    onlyADormantAccount();

    await GET(makeRequest(REAL_SECRET));

    expect(adminMock.from).toHaveBeenCalledWith("reengagement_sends");
  });

  it("does not send when the slot is already claimed", async () => {
    // The unique constraint is what actually prevents the duplicate; this
    // is the route honouring its answer rather than mailing anyway.
    adminMock.queueResult("follow_ups", { data: [], error: null });
    adminMock.queueResult("profiles", { data: [dormant()], error: null });
    adminMock.queueResult("cases", { data: [], error: null });
    adminMock.queueResult("bills", { data: [], error: null });
    adminMock.queueResult("reengagement_sends", { data: [], error: null });
    adminMock.queueResult("reengagement_sends", { data: null, error: { message: "duplicate key", code: "23505" } });
    adminMock.getUserById.mockResolvedValue({
      data: { user: { email_confirmed_at: new Date().toISOString() } },
      error: null,
    });

    const body = await (await GET(makeRequest(REAL_SECRET))).json();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(body.nudges).toMatchObject({ sent: 0, skipped: 1 });
  });

  it("leaves a real customer alone", async () => {
    adminMock.queueResult("follow_ups", { data: [], error: null });
    adminMock.queueResult("profiles", { data: [dormant()], error: null });
    adminMock.queueResult("cases", { data: [{ user_id: "user-1" }], error: null });
    adminMock.queueResult("bills", { data: [], error: null });
    adminMock.queueResult("reengagement_sends", { data: [], error: null });
    adminMock.getUserById.mockResolvedValue({
      data: { user: { email_confirmed_at: new Date().toISOString() } },
      error: null,
    });

    const body = await (await GET(makeRequest(REAL_SECRET))).json();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(body.nudges).toMatchObject({ sent: 0, skipped: 1 });
  });

  it("writes to someone who registered in Spanish in Spanish", async () => {
    onlyADormantAccount(dormant({ communication_language: "es" }));

    await GET(makeRequest(REAL_SECRET));

    const sent = sendEmail.mock.calls[0][0] as { subject: string; html: string };
    expect(sent.subject).toMatch(/factura/i);
    expect(sent.html).toMatch(/Dejar de recibir/i);
  });

  it("sends nothing at all when no secret is available to sign the link", async () => {
    // Without a signature the unsubscribe link cannot be trusted, and mail
    // with a broken opt-out is worse than no mail.
    vi.stubEnv("EMAIL_LINK_SECRET", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    onlyADormantAccount();

    const body = await (await GET(makeRequest(REAL_SECRET))).json();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(body.nudges).toMatchObject({ sent: 0 });
  });
});
