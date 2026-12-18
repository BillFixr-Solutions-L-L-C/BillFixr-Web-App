import { beforeEach, describe, expect, it, vi } from "vitest";

import { unsubscribeToken } from "@/lib/reengagement";

const update = vi.fn();
const eq = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => ({
      update: (patch: unknown) => {
        update(table, patch);
        return { eq: (col: string, val: string) => { eq(col, val); return Promise.resolve({ error: null }); } };
      },
    }),
  }),
}));

const { GET } = await import("./route");

const SECRET = "test-link-secret";

function link(userId: string, token: string) {
  return new Request(`http://localhost/api/email/unsubscribe?u=${userId}&t=${token}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("EMAIL_LINK_SECRET", SECRET);
});

describe("GET /api/email/unsubscribe", () => {
  // Deliberately not behind auth: someone who registered, never used the
  // service and wants the nudges to stop will not log in to arrange it --
  // they will press "mark as spam", which costs the sending domain far
  // more. That domain also carries the hospital appeal letters.
  it("opts the account out on a valid link", async () => {
    const res = await GET(link("user-1", unsubscribeToken("user-1", SECRET)));

    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledWith("profiles", { reengagement_opted_out: true });
    expect(eq).toHaveBeenCalledWith("id", "user-1");
  });

  it("refuses a forged token and changes nothing", async () => {
    const res = await GET(link("user-2", unsubscribeToken("user-1", SECRET)));

    expect(res.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses a bare id with no token", async () => {
    const res = await GET(new Request("http://localhost/api/email/unsubscribe?u=user-1"));

    expect(res.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it("answers with a page, not a redirect", async () => {
    // Often opened in a mail client's embedded browser with no session. A
    // redirect into a signed-out app route reads as a failure.
    const res = await GET(link("user-1", unsubscribeToken("user-1", SECRET)));

    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("unsubscribed");
  });

  it("tells the reader their case emails are unaffected", async () => {
    // The opt-out covers promotional mail only. Someone who later opens a
    // case must not be left wondering whether they muted their own case.
    const body = await (await GET(link("user-1", unsubscribeToken("user-1", SECRET)))).text();

    expect(body).toMatch(/still email you about that one/i);
  });

  it("does not leak the id into the failure page", async () => {
    const body = await (await GET(link("user-9", "bogus"))).text();

    expect(body).not.toContain("user-9");
  });
});
