import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getDomainAccess, hasDomainAccess } from "@/lib/domainAccess";
import { describeStripeConfiguration } from "@/lib/stripeMode";
import { stripe } from "@/lib/stripe";

// Is this site taking real money yet, and do the three Stripe settings
// agree with each other?
//
// Going live is a Vercel environment change, not a deploy, so there is no
// build or test that can catch a half-finished one -- and each of the
// ways it can be half-finished fails silently at the till. See
// @/lib/stripeMode for what each one does.
//
// Admin-gated and finance-scoped, like the rest of the ops surfaces.
// Reports modes, never keys: a Stripe key states its mode in its prefix,
// and the prefix is all this needs.
export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { data: caller } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (caller?.role !== "admin") {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!hasDomainAccess(await getDomainAccess(supabase, "finance"))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const configuration = describeStripeConfiguration({
    secretKey: process.env.STRIPE_SECRET_KEY,
    publishableKey: process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
  });

  // The prefix says what the key claims. This says whether Stripe agrees:
  // a rotated or revoked key has the right prefix and authenticates
  // against nothing, which on the day of a cutover is exactly the mistake
  // worth catching before a customer finds it.
  let account: { reachable: boolean; livemode: boolean | null } = {
    reachable: false,
    livemode: null,
  };
  if (configuration.secret === "live" || configuration.secret === "test") {
    try {
      const balance = await stripe.balance.retrieve();
      account = { reachable: true, livemode: balance.livemode };
      if (balance.livemode !== (configuration.secret === "live")) {
        // Shouldn't be reachable -- it would mean the prefix and the
        // account disagree -- but if it ever is, the account wins.
        configuration.problems.push(
          "Stripe reports a different mode from the one the secret key's prefix claims.",
        );
      }
    } catch (err) {
      console.error("Stripe did not accept the configured secret key", err);
      configuration.problems.push("Stripe did not accept the configured secret key.");
    }
  }

  return NextResponse.json({
    ...configuration,
    account,
    ready: configuration.problems.length === 0 && account.reachable,
  });
}
