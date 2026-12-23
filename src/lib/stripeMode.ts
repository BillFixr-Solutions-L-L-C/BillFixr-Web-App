// Which Stripe account the site is actually wired to, and whether the
// three pieces agree.
//
// Going live is not a code change -- `src/lib/stripe.ts` reads whatever
// key it is given -- it is three environment variables set on Vercel, and
// they can disagree. The failures that produces are quiet ones:
//
//   live secret + test publishable  -> the browser builds a payment
//        intent against a different account from the one the server
//        confirms it on. The customer sees a card form that never settles.
//   test secret + live publishable  -> the same, mirrored.
//   webhook secret from the wrong mode -> every event fails its signature
//        check, the webhook 400s, and no payment is ever recorded. The
//        charge happens. Nothing in our database says so.
//
// The third one is the dangerous one: the money moves and the case stays
// unpaid, which is the same shape as the bug reported on 2026-12-23 where
// a paid case could not open the bill it had paid for -- except with no
// payment record to repair from. So this is checkable, from an admin
// screen, before and after the switch.
//
// Nothing here reads or returns a key. A Stripe key states its own mode
// in its prefix, and the prefix is all this needs.

export type StripeKeyMode = "live" | "test" | "unknown" | "missing";

/** The mode a Stripe key declares, from its prefix alone. */
export function stripeKeyMode(key: string | undefined | null): StripeKeyMode {
  const value = (key ?? "").trim();
  if (!value) return "missing";
  // Restricted keys (rk_live_/rk_test_) carry the same marker.
  if (/^(sk|pk|rk)_live_/.test(value)) return "live";
  if (/^(sk|pk|rk)_test_/.test(value)) return "test";
  return "unknown";
}

export type StripeConfiguration = {
  secret: StripeKeyMode;
  publishable: StripeKeyMode;
  webhookSecret: "present" | "missing";
  /** True only when both keys are present, readable, and the same mode. */
  consistent: boolean;
  /** Every reason this configuration would not take a real payment. */
  problems: string[];
  /** What a reader still has to confirm by hand. */
  warnings: string[];
};

export function describeStripeConfiguration(env: {
  secretKey?: string | null;
  publishableKey?: string | null;
  webhookSecret?: string | null;
}): StripeConfiguration {
  const secret = stripeKeyMode(env.secretKey);
  const publishable = stripeKeyMode(env.publishableKey);
  const webhookSecret = (env.webhookSecret ?? "").trim() ? "present" : "missing";

  const problems: string[] = [];
  if (secret === "missing") problems.push("STRIPE_SECRET_KEY is not set.");
  if (publishable === "missing") problems.push("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY is not set.");
  if (secret === "unknown") problems.push("STRIPE_SECRET_KEY does not look like a Stripe key.");
  if (publishable === "unknown") {
    problems.push("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY does not look like a Stripe key.");
  }
  if (webhookSecret === "missing") {
    // Without it every event fails its signature check and no payment is
    // ever recorded, while the charges still go through.
    problems.push("STRIPE_WEBHOOK_SECRET is not set, so no payment will ever be recorded.");
  }

  const bothReadable =
    (secret === "live" || secret === "test") && (publishable === "live" || publishable === "test");
  const consistent = bothReadable && secret === publishable;
  if (bothReadable && !consistent) {
    problems.push(
      `The secret key is in ${secret} mode and the publishable key is in ${publishable} mode. ` +
        "A payment started in one account cannot be confirmed in the other.",
    );
  }

  const warnings: string[] = [];
  if (webhookSecret === "present") {
    // whsec_ carries no mode marker, so this is the one piece no check
    // can verify from the value. It has to come from the endpoint
    // registered in the SAME mode as the keys above.
    warnings.push(
      "A webhook signing secret does not say which mode it belongs to. Confirm it was copied " +
        `from the ${consistent ? secret : "matching"}-mode endpoint for ` +
        "https://www.billfixr.com/api/webhooks/stripe, listening for payment_intent.succeeded, " +
        "payment_intent.payment_failed, charge.refunded and the three charge.dispute.* events.",
    );
  }
  if (consistent && secret === "test") {
    warnings.push("This site is in Stripe test mode. Real cards will not be charged.");
  }

  return { secret, publishable, webhookSecret, consistent, problems, warnings };
}
