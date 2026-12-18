import { describe, expect, it, vi } from "vitest";

import {
  REENGAGEMENT_STAGES,
  mayNudge,
  reengagementSecret,
  stageDue,
  unsubscribeToken,
  unsubscribeTokenValid,
  unsubscribeUrl,
} from "@/lib/reengagement";

const NOW = new Date("2026-12-18T12:00:00Z");

function daysAgo(days: number): string {
  return new Date(NOW.getTime() - days * 86_400_000).toISOString();
}

describe("mayNudge", () => {
  // The guard that matters. On 2026-12-18 the project had 600 accounts and
  // 593 had never created a case -- but 555 of those had never confirmed
  // an address or signed in even once. Mailing the larger number would
  // have been a bulk send from billfixr.com to addresses nobody has proved
  // exist, and that is the domain the hospital appeal letters go out on.
  it("never mails an address nobody has confirmed", () => {
    expect(mayNudge({ emailConfirmed: false, hasEverUsed: false, optedOut: false })).toBe(false);
  });

  it("mails a confirmed account that never used the service", () => {
    expect(mayNudge({ emailConfirmed: true, hasEverUsed: false, optedOut: false })).toBe(true);
  });

  it("leaves a real customer alone", () => {
    expect(mayNudge({ emailConfirmed: true, hasEverUsed: true, optedOut: false })).toBe(false);
  });

  it("respects an unsubscribe", () => {
    expect(mayNudge({ emailConfirmed: true, hasEverUsed: false, optedOut: true })).toBe(false);
  });
});

describe("stageDue", () => {
  it("sends nothing in the first month", () => {
    expect(stageDue(daysAgo(10), [], NOW)).toBeNull();
    expect(stageDue(daysAgo(29), [], NOW)).toBeNull();
  });

  it("sends the first nudge at a month", () => {
    expect(stageDue(daysAgo(31), [], NOW)).toBe("month_1");
  });

  it("does not repeat a stage already sent", () => {
    expect(stageDue(daysAgo(40), ["month_1"], NOW)).toBeNull();
  });

  it("sends the second nudge at three months", () => {
    expect(stageDue(daysAgo(95), ["month_1"], NOW)).toBe("month_3");
  });

  it("gives a long-dormant account the later message, not the earlier one", () => {
    // Someone who registered four months ago and has had nothing from us
    // should not get the one-month email now and the three-month email in
    // sixty days. That reads as a system that had only just noticed them.
    expect(stageDue(daysAgo(120), [], NOW)).toBe("month_3");
  });

  it("never walks back down the sequence", () => {
    expect(stageDue(daysAgo(120), ["month_3"], NOW)).toBeNull();
  });

  it("stops after the last stage", () => {
    const all = REENGAGEMENT_STAGES.map((s) => s.stage);
    expect(stageDue(daysAgo(400), all, NOW)).toBeNull();
  });

  it("sends nothing off a date it could not read", () => {
    expect(stageDue("whenever", [], NOW)).toBeNull();
  });
});

describe("the unsubscribe link", () => {
  it("cannot be forged for another account", () => {
    const mine = unsubscribeToken("user-1", "k");
    expect(unsubscribeTokenValid("user-2", mine, "k")).toBe(false);
    expect(unsubscribeTokenValid("user-1", mine, "k")).toBe(true);
  });

  it("is rejected when it is the wrong length, without throwing", () => {
    // timingSafeEqual throws on a length mismatch, so the length is
    // checked first. A crash here would be a 500 on an unsubscribe link,
    // which sends the recipient to the spam button instead.
    expect(() => unsubscribeTokenValid("user-1", "short", "k")).not.toThrow();
    expect(unsubscribeTokenValid("user-1", "short", "k")).toBe(false);
    expect(unsubscribeTokenValid("user-1", "", "k")).toBe(false);
  });

  it("does not validate under a different secret", () => {
    expect(unsubscribeTokenValid("user-1", unsubscribeToken("user-1", "k1"), "k2")).toBe(false);
  });

  it("builds a url carrying the id and the token", () => {
    const url = unsubscribeUrl("user-1", "k", "https://www.billfixr.com");
    expect(url).toContain("/api/email/unsubscribe");
    expect(url).toContain("u=user-1");
    expect(url).toContain(`t=${unsubscribeToken("user-1", "k")}`);
  });

  it("has no hardcoded fallback secret", () => {
    vi.stubEnv("EMAIL_LINK_SECRET", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    expect(reengagementSecret()).toBeNull();
    vi.unstubAllEnvs();
  });
});
