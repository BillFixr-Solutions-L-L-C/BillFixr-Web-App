import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const serverMock = createSupabaseMock();
const balanceRetrieve = vi.fn();

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => serverMock.client) }));
vi.mock("@/lib/stripe", () => ({ stripe: { balance: { retrieve: () => balanceRetrieve() } } }));

const { GET } = await import("./route");

const ADMIN = { id: "admin-1" };
const LIVE = "sk_live_" + "x".repeat(90);
const TEST = "sk_test_" + "x".repeat(90);
const PK_LIVE = "pk_live_" + "x".repeat(90);
const PK_TEST = "pk_test_" + "x".repeat(90);
const WHSEC = "whsec_" + "x".repeat(40);

const saved = { ...process.env };

function allowAdmin(access = "full") {
  serverMock.getUser.mockResolvedValue({ data: { user: ADMIN } });
  serverMock.queueResult("profiles", { data: { role: "admin" }, error: null });
  serverMock.rpc.mockResolvedValue({ data: access, error: null });
}

function env(secret?: string, publishable?: string, webhook?: string) {
  process.env.STRIPE_SECRET_KEY = secret;
  process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = publishable;
  process.env.STRIPE_WEBHOOK_SECRET = webhook;
}

beforeEach(() => {
  vi.clearAllMocks();
  serverMock.reset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  balanceRetrieve.mockResolvedValue({ livemode: true });
});

afterEach(() => {
  process.env = { ...saved };
});

describe("GET /api/admin/payments/stripe-mode", () => {
  it("returns 401 without a session", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: null } });
    expect((await GET()).status).toBe(401);
  });

  it("returns 403 for a signed-in customer", async () => {
    serverMock.getUser.mockResolvedValue({ data: { user: ADMIN } });
    serverMock.queueResult("profiles", { data: { role: "customer" }, error: null });
    expect((await GET()).status).toBe(403);
  });

  it("returns 403 for an admin with no finance access", async () => {
    allowAdmin("none");
    expect((await GET()).status).toBe(403);
  });

  it("reports a complete live configuration as ready", async () => {
    allowAdmin();
    env(LIVE, PK_LIVE, WHSEC);

    const body = await (await GET()).json();

    expect(body.ready).toBe(true);
    expect(body.secret).toBe("live");
    expect(body.consistent).toBe(true);
    expect(body.account).toEqual({ reachable: true, livemode: true });
  });

  it("is not ready while the site is still in test mode with no webhook secret", async () => {
    allowAdmin();
    env(TEST, PK_TEST, "");
    balanceRetrieve.mockResolvedValue({ livemode: false });

    const body = await (await GET()).json();

    expect(body.ready).toBe(false);
    expect(body.problems.join(" ")).toMatch(/no payment will ever be recorded/i);
  });

  it("catches a half-finished cutover", async () => {
    allowAdmin();
    env(LIVE, PK_TEST, WHSEC);

    const body = await (await GET()).json();

    expect(body.ready).toBe(false);
    expect(body.consistent).toBe(false);
  });

  it("says so when Stripe rejects the key", async () => {
    // A rotated or revoked key keeps its prefix. Reading the prefix alone
    // would call that configuration ready.
    allowAdmin();
    env(LIVE, PK_LIVE, WHSEC);
    balanceRetrieve.mockRejectedValue(new Error("Invalid API Key provided"));

    const body = await (await GET()).json();

    expect(body.ready).toBe(false);
    expect(body.account.reachable).toBe(false);
    expect(body.problems.join(" ")).toMatch(/did not accept the configured secret key/i);
  });

  it("does not leak Stripe's error message", async () => {
    allowAdmin();
    env(LIVE, PK_LIVE, WHSEC);
    balanceRetrieve.mockRejectedValue(new Error("Invalid API Key provided: sk_live_abcdef"));

    const body = await (await GET()).json();

    expect(JSON.stringify(body)).not.toContain("sk_live_abcdef");
  });

  it("believes Stripe over the prefix when they disagree", async () => {
    allowAdmin();
    env(LIVE, PK_LIVE, WHSEC);
    balanceRetrieve.mockResolvedValue({ livemode: false });

    const body = await (await GET()).json();

    expect(body.ready).toBe(false);
    expect(body.problems.join(" ")).toMatch(/different mode from the one the secret key's prefix claims/i);
  });

  it("does not call Stripe at all when the key is missing", async () => {
    allowAdmin();
    env(undefined, PK_LIVE, WHSEC);

    const body = await (await GET()).json();

    expect(balanceRetrieve).not.toHaveBeenCalled();
    expect(body.ready).toBe(false);
  });

  it("never returns a key", async () => {
    allowAdmin();
    env(LIVE, PK_LIVE, WHSEC);

    const body = await (await GET()).json();

    expect(JSON.stringify(body)).not.toContain("x".repeat(20));
  });
});
