import { describe, expect, it } from "vitest";
import { describeStripeConfiguration, stripeKeyMode } from "./stripeMode";

const LIVE = "sk_live_" + "x".repeat(90);
const TEST = "sk_test_" + "x".repeat(90);
const PK_LIVE = "pk_live_" + "x".repeat(90);
const PK_TEST = "pk_test_" + "x".repeat(90);
const WHSEC = "whsec_" + "x".repeat(40);

describe("stripeKeyMode", () => {
  it("reads the mode off the prefix", () => {
    expect(stripeKeyMode(LIVE)).toBe("live");
    expect(stripeKeyMode(TEST)).toBe("test");
    expect(stripeKeyMode(PK_LIVE)).toBe("live");
    expect(stripeKeyMode(PK_TEST)).toBe("test");
  });

  it("knows restricted keys carry the same marker", () => {
    expect(stripeKeyMode("rk_live_abc")).toBe("live");
    expect(stripeKeyMode("rk_test_abc")).toBe("test");
  });

  it("separates absent from unreadable", () => {
    // "missing" is a thing nobody set. "unknown" is a thing somebody set
    // to the wrong value, and they are different conversations.
    expect(stripeKeyMode(undefined)).toBe("missing");
    expect(stripeKeyMode("")).toBe("missing");
    expect(stripeKeyMode("   ")).toBe("missing");
    expect(stripeKeyMode("not-a-key")).toBe("unknown");
    expect(stripeKeyMode(WHSEC)).toBe("unknown");
  });

  it("does not read a mode out of the middle of a string", () => {
    // Guards against matching "live" anywhere rather than as the prefix.
    expect(stripeKeyMode("whsec_sk_live_nonsense")).toBe("unknown");
  });
});

describe("describeStripeConfiguration", () => {
  it("passes a complete live configuration", () => {
    const c = describeStripeConfiguration({
      secretKey: LIVE,
      publishableKey: PK_LIVE,
      webhookSecret: WHSEC,
    });
    expect(c.consistent).toBe(true);
    expect(c.secret).toBe("live");
    expect(c.problems).toEqual([]);
  });

  it("passes a complete test configuration but says so", () => {
    // A green light that does not distinguish test from live is how a
    // launch day ends with nobody charged.
    const c = describeStripeConfiguration({
      secretKey: TEST,
      publishableKey: PK_TEST,
      webhookSecret: WHSEC,
    });
    expect(c.problems).toEqual([]);
    expect(c.warnings.join(" ")).toMatch(/test mode. Real cards will not be charged/i);
  });

  it("catches a half-finished cutover in either direction", () => {
    const forward = describeStripeConfiguration({
      secretKey: LIVE,
      publishableKey: PK_TEST,
      webhookSecret: WHSEC,
    });
    expect(forward.consistent).toBe(false);
    expect(forward.problems.join(" ")).toMatch(/secret key is in live mode and the publishable key is in test mode/i);

    const backward = describeStripeConfiguration({
      secretKey: TEST,
      publishableKey: PK_LIVE,
      webhookSecret: WHSEC,
    });
    expect(backward.consistent).toBe(false);
    expect(backward.problems.join(" ")).toMatch(/secret key is in test mode and the publishable key is in live mode/i);
  });

  it("treats a missing webhook secret as a problem, not a warning", () => {
    // The charge still goes through. Nothing records it. That is worse
    // than a payment that fails, because the customer has paid.
    const c = describeStripeConfiguration({
      secretKey: LIVE,
      publishableKey: PK_LIVE,
      webhookSecret: "",
    });
    expect(c.problems.join(" ")).toMatch(/no payment will ever be recorded/i);
  });

  it("will not claim a webhook secret is in the right mode", () => {
    // whsec_ carries no mode marker. Saying nothing would let a reader
    // assume it had been checked.
    const c = describeStripeConfiguration({
      secretKey: LIVE,
      publishableKey: PK_LIVE,
      webhookSecret: WHSEC,
    });
    expect(c.warnings.join(" ")).toMatch(/does not say which mode it belongs to/i);
    expect(c.warnings.join(" ")).toMatch(/live-mode endpoint/i);
  });

  it("names the events the endpoint has to be subscribed to", () => {
    // An endpoint registered for the wrong events is signed correctly and
    // silent, which looks exactly like no traffic.
    const c = describeStripeConfiguration({
      secretKey: LIVE,
      publishableKey: PK_LIVE,
      webhookSecret: WHSEC,
    });
    const text = c.warnings.join(" ");
    for (const event of [
      "payment_intent.succeeded",
      "payment_intent.payment_failed",
      "charge.refunded",
      "charge.dispute",
    ]) {
      expect(text).toContain(event);
    }
  });

  it("reports every missing piece at once", () => {
    const c = describeStripeConfiguration({});
    expect(c.problems).toHaveLength(3);
    expect(c.consistent).toBe(false);
  });

  it("never returns a key", () => {
    // The whole point of reading the prefix instead of the value.
    const c = describeStripeConfiguration({
      secretKey: LIVE,
      publishableKey: PK_LIVE,
      webhookSecret: WHSEC,
    });
    expect(JSON.stringify(c)).not.toContain("x".repeat(20));
  });
});
