import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const generateLink = vi.fn();
const sendEmail = vi.fn();
/** Rows the signup_attempts lookup finds for this caller. */
let attemptRows: { created_at: string }[] = [];
const insertAttempt = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    auth: { admin: { generateLink } },
    from: () => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        gte: () => chain,
        order: () => chain,
        limit: () => Promise.resolve({ data: attemptRows, error: null }),
        insert: (row: unknown) => {
          insertAttempt(row);
          return Promise.resolve({ error: null });
        },
      };
      return chain;
    },
  }),
}));
vi.mock("@/lib/email", () => ({ sendEmail }));

const { POST } = await import("./route");

function req(body: unknown) {
  return new Request("http://localhost/api/auth/register", { method: "POST", body: JSON.stringify(body) });
}

const VALID = { email: "ana@example.com", password: "Password1", name: "Ana Ruiz", language: "es" };

function created(token = "TOKENHASH") {
  generateLink.mockResolvedValue({
    data: { properties: { hashed_token: token }, user: { id: "user-1" } },
    error: null,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  sendEmail.mockResolvedValue({});
  attemptRows = [];
  vi.stubEnv("SIGNUP_IP_SALT", "test-salt");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A request that arrives with an address, as one does behind Vercel. */
function reqFrom(body: unknown, ip = "203.0.113.7") {
  return new Request("http://localhost/api/auth/register", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "x-forwarded-for": `9.9.9.9, ${ip}` },
  });
}

describe("POST /api/auth/register", () => {
  it("rejects a bad email, a short password or a missing name", async () => {
    for (const body of [
      { ...VALID, email: "nope" },
      { ...VALID, password: "short" },
      { ...VALID, name: "" },
    ]) {
      expect((await POST(req(body))).status).toBe(400);
    }
    expect(generateLink).not.toHaveBeenCalled();
  });

  it("creates the account with the language in its metadata", async () => {
    created();

    const res = await POST(req(VALID));

    expect(res.status).toBe(200);
    expect(generateLink).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "signup",
        email: "ana@example.com",
        password: "Password1",
        options: { data: { name: "Ana Ruiz", communication_language: "es" } },
      }),
    );
  });

  it("sends our own confirmation email, in the language asked for", async () => {
    // The whole point. GoTrue's template cannot read a language, so this
    // email is ours: our sender, our template, their language.
    created();

    await POST(req(VALID));

    const sent = sendEmail.mock.calls[0][0];
    expect(sent.to).toBe("ana@example.com");
    expect(sent.subject).toBe("Confirme su cuenta de BillFixr");
    expect(String(sent.html)).toContain("Confirmar cuenta");
    expect(String(sent.html)).toContain('<html lang="es">');
  });

  it("puts the real confirmation token in the link", async () => {
    // A confirmation email whose link does not work is worse than none.
    created("abc123");

    await POST(req(VALID));

    expect(String(sendEmail.mock.calls[0][0].html)).toContain("token_hash=abc123");
    expect(String(sendEmail.mock.calls[0][0].html)).toContain("type=signup");
  });

  it("writes English to someone who registered in English", async () => {
    created();

    await POST(req({ ...VALID, language: "en" }));

    expect(sendEmail.mock.calls[0][0].subject).toBe("Confirm your BillFixr account");
  });

  it("does not reveal that an address is already a confirmed account", async () => {
    // Supabase refuses with 422 for a confirmed user. Answering
    // differently here would make this route a way of asking who has an
    // account, so it answers exactly as it does on success -- and sends
    // nothing.
    generateLink.mockResolvedValue({ data: null, error: { status: 422, message: "User already registered" } });

    const res = await POST(req(VALID));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ confirmationSent: true });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("passes a database rejection back so the form can explain it", async () => {
    // The disposable-domain trigger surfaces this way, and the form
    // turns it into its own message.
    generateLink.mockResolvedValue({
      data: null,
      error: { status: 500, message: "Database error creating new user" },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(req(VALID));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Database error/);
  });

  it("still reports success when the email cannot be sent", async () => {
    // The account exists either way. Failing here would leave someone
    // with an account and no way to ask for the link again.
    vi.spyOn(console, "error").mockImplementation(() => {});
    created();
    sendEmail.mockRejectedValue(new Error("resend down"));

    expect((await POST(req(VALID))).status).toBe(200);
  });
});

describe("keeping the bots out", () => {
  // 600 registrations, 555 of which never confirmed the address and never
  // signed in, measured 2026-12-18. The rows were never the problem: each
  // of those sent a confirmation email from billfixr.com to an address
  // that may not exist, and that is the domain the hospital appeal letters
  // go out on.

  it("creates nothing and sends nothing when the honeypot is filled", async () => {
    created();

    const res = await POST(reqFrom({ ...VALID, company: "Acme Industries" }));

    expect(res.status).toBe(200);
    expect(generateLink).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("tells a bot it succeeded", async () => {
    // Deliberate. A bot told its trick failed tries another; one told it
    // worked has no reason to. The response has to be indistinguishable
    // from a real signup, including the body.
    created();
    const trapped = await POST(reqFrom({ ...VALID, company: "x" }));
    const real = await POST(reqFrom(VALID));

    const trappedBody = (await trapped.json()) as Record<string, unknown>;
    const realBody = (await real.json()) as Record<string, unknown>;
    // Same shape and same status. The ids differ -- one is real and one is
    // not -- but a caller cannot tell which is which from the outside,
    // which is the whole requirement. An earlier version omitted the id on
    // the trapped path and that alone gave the trap away.
    expect(Object.keys(trappedBody).sort()).toEqual(Object.keys(realBody).sort());
    expect(trappedBody.ok).toBe(realBody.ok);
    expect(trappedBody.confirmationSent).toBe(realBody.confirmationSent);
    expect(String(trappedBody.userId)).toMatch(/^[0-9a-f-]{36}$/);
    expect(trapped.status).toBe(real.status);
  });

  it("records the honeypot hit so the rate is visible", async () => {
    created();

    await POST(reqFrom({ ...VALID, company: "x" }));

    expect(insertAttempt).toHaveBeenCalledWith(expect.objectContaining({ outcome: "honeypot" }));
  });

  it("lets an ordinary registration through and logs the attempt", async () => {
    created();

    const res = await POST(reqFrom(VALID));

    expect(res.status).toBe(200);
    expect(generateLink).toHaveBeenCalledTimes(1);
    expect(insertAttempt).toHaveBeenCalledWith(expect.objectContaining({ outcome: "allowed" }));
  });

  it("refuses a caller that has already tried too often", async () => {
    created();
    attemptRows = [
      { created_at: new Date(Date.now() - 60_000).toISOString() },
      { created_at: new Date(Date.now() - 120_000).toISOString() },
      { created_at: new Date(Date.now() - 180_000).toISOString() },
    ];

    const res = await POST(reqFrom(VALID));

    expect(res.status).toBe(429);
    expect(generateLink).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(insertAttempt).toHaveBeenCalledWith(expect.objectContaining({ outcome: "rate_limited" }));
  });

  it("never stores the caller's address", async () => {
    // The log identifies a repeat caller to us and to nobody else.
    created();

    await POST(reqFrom(VALID));

    const row = insertAttempt.mock.calls[0][0] as { ip_hash: string };
    expect(row.ip_hash).not.toContain("203.0.113.7");
    expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("does not block registration when no address was reported", async () => {
    // Should not happen behind Vercel, but it must not take signup down
    // if it ever does.
    created();

    const res = await POST(req(VALID));

    expect(res.status).toBe(200);
    expect(generateLink).toHaveBeenCalledTimes(1);
  });
});
