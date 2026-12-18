import { describe, expect, it, vi } from "vitest";

import {
  SIGNUP_ATTEMPTS_PER_DAY,
  SIGNUP_ATTEMPTS_PER_HOUR,
  callerAddress,
  checkSignupLimit,
  hashAddress,
  signupHashSecret,
} from "@/lib/signupRateLimit";

const NOW = new Date("2026-12-18T12:00:00Z");

function minutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60_000).toISOString();
}

/** A Supabase query chain that resolves to the given attempt rows. */
function store(rows: { created_at: string }[] | null, error: { message: string } | null = null) {
  const chain = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    gte: vi.fn(() => chain),
    order: vi.fn(() => chain),
    limit: vi.fn(() => Promise.resolve({ data: rows, error })),
  };
  return { from: vi.fn(() => chain) } as never;
}

describe("callerAddress", () => {
  // x-forwarded-for is client-settable. Vercel APPENDS the real peer, so
  // the platform's own value is the last entry. Reading the first would
  // let anyone send a different identity on every request and defeat the
  // limit entirely -- which is worse than having no limit, because it
  // would look like one.
  it("takes the last hop, not the first", () => {
    const headers = new Headers({ "x-forwarded-for": "9.9.9.9, 203.0.113.7" });
    expect(callerAddress(headers)).toBe("203.0.113.7");
  });

  it("ignores a spoofed chain when the platform gives a real ip", () => {
    const headers = new Headers({
      "x-forwarded-for": "9.9.9.9, 8.8.8.8",
      "x-real-ip": "203.0.113.7",
    });
    expect(callerAddress(headers)).toBe("203.0.113.7");
  });

  it("is null when nothing reported an address", () => {
    expect(callerAddress(new Headers())).toBeNull();
  });
});

describe("hashAddress", () => {
  it("is stable for one address and different for another", () => {
    expect(hashAddress("203.0.113.7", "k")).toBe(hashAddress("203.0.113.7", "k"));
    expect(hashAddress("203.0.113.7", "k")).not.toBe(hashAddress("203.0.113.8", "k"));
  });

  it("is keyed, so the same address under another secret does not match", () => {
    // Not decoration. The whole IPv4 space is four billion values, so an
    // unkeyed digest of an address is reversible by anyone who enumerates
    // it. A different key must give a different digest or the key is doing
    // nothing.
    expect(hashAddress("203.0.113.7", "k1")).not.toBe(hashAddress("203.0.113.7", "k2"));
  });

  it("never stores the address itself", () => {
    expect(hashAddress("203.0.113.7", "k")).not.toContain("203.0.113.7");
  });

  it("has no hardcoded fallback secret", () => {
    // A constant key is the same as no key.
    vi.stubEnv("SIGNUP_IP_SALT", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    expect(signupHashSecret()).toBeNull();
    vi.unstubAllEnvs();
  });
});

describe("checkSignupLimit", () => {
  it("allows a first attempt", async () => {
    expect(await checkSignupLimit(store([]), "h", NOW)).toEqual({ allowed: true });
  });

  it("allows up to the hourly limit and refuses the next", async () => {
    const under = Array.from({ length: SIGNUP_ATTEMPTS_PER_HOUR - 1 }, () => ({ created_at: minutesAgo(5) }));
    expect(await checkSignupLimit(store(under), "h", NOW)).toEqual({ allowed: true });

    const at = Array.from({ length: SIGNUP_ATTEMPTS_PER_HOUR }, () => ({ created_at: minutesAgo(5) }));
    expect(await checkSignupLimit(store(at), "h", NOW)).toMatchObject({ allowed: false, reason: "hourly" });
  });

  it("lets the hour roll off", async () => {
    const old = Array.from({ length: SIGNUP_ATTEMPTS_PER_HOUR }, () => ({ created_at: minutesAgo(90) }));
    expect(await checkSignupLimit(store(old), "h", NOW)).toEqual({ allowed: true });
  });

  it("still refuses a caller spread thinly across the day", async () => {
    // Three an hour is the hourly gate; someone pacing themselves under it
    // would otherwise get unlimited signups out of a single address.
    const spread = Array.from({ length: SIGNUP_ATTEMPTS_PER_DAY }, (_, i) => ({
      created_at: minutesAgo(70 + i * 60),
    }));
    expect(await checkSignupLimit(store(spread), "h", NOW)).toMatchObject({
      allowed: false,
      reason: "daily",
    });
  });

  it("fails open when the database cannot answer", async () => {
    // Deliberate. The failure this guards against costs deliverability;
    // the failure of being too strict is a patient with a medical bill
    // being told they cannot make an account. Letting a bot through while
    // the database is unreachable is much the cheaper mistake.
    const verdict = await checkSignupLimit(store(null, { message: "connection refused" }), "h", NOW);
    expect(verdict).toEqual({ allowed: true });
  });
});
