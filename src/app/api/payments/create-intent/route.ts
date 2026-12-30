import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { isFullyRefunded } from "@/lib/refundedPayment";
import { stripe, COMMITMENT_FEE_CENTS, MIN_CHARGE_CENTS } from "@/lib/stripe";
import { describeMissing, missingRequiredInformation } from "@/lib/requiredInformation";
import { successFeeAmount, successFeePercentage, successFeeSaving } from "@/lib/successFee";
import { getNegotiation } from "@/lib/automation-engine";
import { isBackendConfigured } from "@/lib/aiStack";
import type { AutomationNegotiation } from "@/types/automation-engine";

type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

// Every dollar amount here is computed server-side from real DB columns
// (or the fixed $5 commitment fee) — the client never supplies an amount,
// for either payment type. That's the whole reason this route exists
// instead of letting the client talk to Stripe directly.
export async function POST(request: Request) {
  const body = await request.json();
  const { type } = body;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  if (type === "commitment_fee") {
    return handleCommitmentFee(supabase, user.id, body.billId);
  }
  if (type === "success_fee") {
    return handleSuccessFee(supabase, user.id, body.caseId);
  }
  return NextResponse.json({ error: "invalid request" }, { status: 400 });
}

async function handleCommitmentFee(supabase: SupabaseClient, userId: string, billId: unknown) {
  if (typeof billId !== "string") {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }

  const { data: bill } = await supabase
    .from("bills")
    .select("id, user_id, provider_name, provider_email, provider_address, provider_support_email, provider_phone")
    .eq("id", billId)
    .single();
  if (!bill || bill.user_id !== userId) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  // A bill can't be scanned until its information step is complete.
  // Enforced here as well as in the form, so an incomplete bill can't be
  // pushed through by calling this directly.
  const { data: profile } = await supabase
    .from("profiles")
    .select("name, address, client_hospital_number")
    .eq("id", userId)
    .single();
  const missing = missingRequiredInformation({
    clientName: profile?.name ?? null,
    address: profile?.address ?? null,
    clientHospitalNumber: profile?.client_hospital_number ?? null,
    hospitalName: bill.provider_name,
    billingManagerEmail: bill.provider_email,
    hospitalAddress: bill.provider_address,
    supportEmail: bill.provider_support_email,
    billingPhone: bill.provider_phone,
  });
  if (missing.length > 0) {
    return NextResponse.json({ error: describeMissing(missing), missing }, { status: 409 });
  }

  const admin = createAdminClient();

  // Idempotency layer 1 (DB): reuse an existing record for this bill
  // instead of writing a second payment_records row — a user returning to
  // an unfinished payment shouldn't produce two rows pointing at what
  // should be the same charge.
  const { existing, failed } = await findPaymentRecord(admin, "commitment_fee", "bill_id", billId);
  if (failed) return tryAgainShortly();

  return createOrReuseIntent({
    admin,
    existing,
    amountCents: COMMITMENT_FEE_CENTS,
    insertRow: { user_id: userId, bill_id: billId, case_id: null, type: "commitment_fee" },
    metadata: { userId, type: "commitment_fee", billId },
    // Idempotency layer 2 (Stripe): even if two requests race past the DB
    // check above at the same instant, the same key means Stripe itself
    // returns the original PaymentIntent instead of creating a second one.
    idempotencyKey: `commitment_fee:${billId}`,
  });
}

async function handleSuccessFee(supabase: SupabaseClient, userId: string, caseId: unknown) {
  if (typeof caseId !== "string") {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, user_id, errors_detected, savings_found, negotiation_id")
    .eq("id", caseId)
    .single();
  if (!caseRow || caseRow.user_id !== userId) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  // "If no errors are found, that's all you ever pay — no success fee."
  // Nothing to charge or track; don't write a payment_records row at all.
  if (caseRow.errors_detected === 0) {
    return NextResponse.json({ noFeeOwed: true });
  }

  if (caseRow.savings_found == null) {
    return NextResponse.json({ error: "case not yet analyzed" }, { status: 409 });
  }

  // The fee is a share of the reduction the PROVIDER actually gave, not of
  // the one the analysis predicted. Those are different numbers and only
  // this route charges a card -- see @/lib/successFee for the measurement
  // that settled it.
  //
  // `undefined` means there is no negotiation to ask, which is the only
  // case where the predicted saving still stands. `null` means there is
  // one and we could not read it, which is a refusal: falling back here
  // would charge the old, higher figure precisely when we are least able
  // to justify it.
  let negotiation: AutomationNegotiation | null | undefined = undefined;
  if (caseRow.negotiation_id) {
    if (!isBackendConfigured("automation-engine")) {
      negotiation = null;
    } else {
      try {
        negotiation = await getNegotiation(caseRow.negotiation_id);
      } catch (err) {
        console.error("Could not read the negotiation to price case", caseId, err);
        negotiation = null;
      }
    }
  }

  const basis = successFeeSaving({ savingsFound: caseRow.savings_found, negotiation });
  if (basis.saving == null) {
    if (basis.reason === "engine_unreachable") {
      // Same principle as the unreadable percentage below: if the price
      // cannot be established, charge nothing and say so.
      return NextResponse.json(
        { error: "We can't calculate your fee right now. Please try again shortly." },
        { status: 503 },
      );
    }
    // The provider has not reduced anything yet, so there is nothing to
    // take a share of. Not an error -- there is simply no fee owed.
    return NextResponse.json({ noFeeOwed: true });
  }

  const admin = createAdminClient();

  // No fallback percentage, deliberately. This used to be `?? 30` while
  // the account was configured for 20, so a settings read that came back
  // empty would have charged half again over the published price without
  // anything looking wrong. A price is not something to guess at: if the
  // configured fee can't be read, charge nothing and say so.
  //
  // The setting is only for a case with no percentage of its own. One
  // with a negotiation is charged at the rate it started with.
  let percentage = successFeePercentage(negotiation, null);
  if (percentage == null) {
    const { data: settings } = await admin.from("app_settings").select("success_fee_percentage").eq("id", 1).single();
    const current = Number(settings?.success_fee_percentage);
    percentage = Number.isFinite(current) && current > 0 ? current : null;
  }
  if (percentage == null) {
    console.error("Refusing to charge a success fee: no readable percentage for case", caseId);
    return NextResponse.json(
      { error: "We can't calculate your fee right now. Please try again shortly." },
      { status: 503 },
    );
  }

  const { data: commitmentPaid } = await admin
    .from("payment_records")
    .select("amount, refunded_amount")
    .eq("case_id", caseId)
    .eq("type", "commitment_fee")
    .eq("status", "paid")
    .maybeSingle();

  const grossCents = Math.round(successFeeAmount(basis.saving, percentage) * 100);
  const alreadyPaidCents = Math.round(
    (Number(commitmentPaid?.amount ?? 0) - Number(commitmentPaid?.refunded_amount ?? 0)) * 100,
  );
  const netCents = grossCents - alreadyPaidCents;

  const { existing, refunded, failed } = await findPaymentRecord(admin, "success_fee", "case_id", caseId);
  if (failed) return tryAgainShortly();

  // Net amount doesn't clear Stripe's own minimum charge — the commitment
  // fee already covers it. Mark it paid directly; nothing to actually
  // charge, so no PaymentIntent involved at all.
  if (netCents < MIN_CHARGE_CENTS) {
    if (existing?.status === "paid") {
      return NextResponse.json({ noFeeOwed: true });
    }
    // A payment opened when more was owed must not stay payable.
    if (existing?.processor_ref) {
      const retired = await retireIntent(existing.processor_ref);
      if (retired === "paid") return NextResponse.json({ alreadyPaid: true });
      if (retired === "busy") return tryAgainShortly();
    }
    const settled = { amount: Math.max(netCents, 0) / 100, status: "paid", processor_ref: null };
    if (existing) {
      await admin.from("payment_records").update(settled).eq("id", existing.id);
    } else {
      await admin.from("payment_records").insert({
        user_id: userId,
        case_id: caseId,
        type: "success_fee",
        ...settled,
      });
    }
    // No Stripe payment involved, so no webhook will fire to complete the
    // case — do it directly here instead, same end state either way.
    await admin.from("cases").update({ status: "paid" }).eq("id", caseId);
    return NextResponse.json({ noFeeOwed: true });
  }

  return createOrReuseIntent({
    admin,
    existing,
    amountCents: netCents,
    insertRow: { user_id: userId, bill_id: null, case_id: caseId, type: "success_fee" },
    metadata: { userId, type: "success_fee", caseId },
    // Under the plain key Stripe could answer with the refunded payment.
    idempotencyKey: refunded ? `success_fee:${caseId}:refunded:${refunded}` : `success_fee:${caseId}`,
  });
}

type PaymentRecord = {
  id: string;
  processor_ref: string | null;
  status: string;
  amount?: number | null;
  refunded_amount?: number | null;
};

/**
 * The record of this fee so far: the paid one if there is one, otherwise
 * the latest.
 *
 * Failed ones included. A declined card leaves the same PaymentIntent open
 * for another try, so skipping its row meant writing a second row for it,
 * and the webhook can only match an intent to one.
 *
 * A success fee refunded in full is not that fee paid. Its row stays as the
 * record of what happened, and the next charge gets a row of its own;
 * `refunded` names the payment it follows.
 *
 * `failed` is not "none found". Treating it as that is how one bill
 * collected six rows: two rows made the read fail, and every failed read
 * added another.
 */
async function findPaymentRecord(
  admin: ReturnType<typeof createAdminClient>,
  type: "commitment_fee" | "success_fee",
  column: "bill_id" | "case_id",
  id: string,
): Promise<{ existing: PaymentRecord | null; refunded: string | null; failed: boolean }> {
  const { data, error } = await admin
    .from("payment_records")
    .select("id, processor_ref, status, amount, refunded_amount")
    .eq(column, id)
    .eq("type", type)
    .order("created_at", { ascending: false });
  if (error) {
    console.error(`Could not read the ${type} records for`, column, id, error);
    return { existing: null, refunded: null, failed: true };
  }
  const all = (data ?? []) as PaymentRecord[];
  const refunded = type === "success_fee" ? all.filter(isFullyRefunded) : [];
  const records = all.filter((r) => !refunded.includes(r));
  return {
    existing: records.find((r) => r.status === "paid") ?? records[0] ?? null,
    refunded: refunded[0]?.processor_ref ?? null,
    failed: false,
  };
}

function tryAgainShortly() {
  return NextResponse.json(
    { error: "We can't take your payment right now. Please try again shortly." },
    { status: 503 },
  );
}

/**
 * Makes sure an earlier PaymentIntent can never be paid.
 *
 * Cancelled rather than repriced: another tab may still be showing the old
 * figure, and changing the amount underneath it would charge the customer
 * something their screen never said.
 */
async function retireIntent(intentId: string): Promise<"retired" | "paid" | "busy"> {
  const intent = await stripe.paymentIntents.retrieve(intentId);
  if (intent.status === "canceled") return "retired";
  if (intent.status === "succeeded") return "paid";
  if (intent.status === "processing" || intent.status === "requires_capture") return "busy";
  try {
    await stripe.paymentIntents.cancel(intentId);
    return "retired";
  } catch (err) {
    // Most likely paid, or cancelled by another tab, in the moment since
    // it was read. The next attempt will see which.
    console.error("Could not cancel PaymentIntent", intentId, err);
    return "busy";
  }
}

async function createOrReuseIntent({
  admin,
  existing,
  amountCents,
  insertRow,
  metadata,
  idempotencyKey,
}: {
  admin: ReturnType<typeof createAdminClient>;
  existing: PaymentRecord | null;
  amountCents: number;
  insertRow: { user_id: string; bill_id: string | null; case_id: string | null; type: string };
  metadata: Record<string, string>;
  idempotencyKey: string;
}) {
  if (existing?.status === "paid") {
    return NextResponse.json({ alreadyPaid: true });
  }
  if (existing?.processor_ref) {
    const intent = await stripe.paymentIntents.retrieve(existing.processor_ref);
    if (intent.status !== "canceled" && intent.amount === amountCents && intent.client_secret) {
      if (existing.status === "failed") {
        // Another try after a declined card. Left as failed, the screen
        // would report the new attempt as failed before it was confirmed.
        await admin.from("payment_records").update({ status: "pending" }).eq("id", existing.id).eq("status", "failed");
      }
      return NextResponse.json({ clientSecret: intent.client_secret, intentId: intent.id, amount: intent.amount / 100 });
    }
    // What is owed has changed since this payment was opened: the provider
    // sent a different balance. Charging the old amount is wrong whichever
    // way it moved.
    const retired = await retireIntent(existing.processor_ref);
    if (retired === "paid") return NextResponse.json({ alreadyPaid: true });
    if (retired === "busy") return tryAgainShortly();
  }

  const intent: Stripe.PaymentIntent = await stripe.paymentIntents.create(
    {
      amount: amountCents,
      currency: "usd",
      metadata,
      automatic_payment_methods: { enabled: true },
    },
    // Stripe answers a repeated key with the first response, which here is
    // the cancelled intent, and rejects it outright for a new amount. So a
    // replacement is keyed by what it replaces.
    {
      idempotencyKey: existing?.processor_ref
        ? `${idempotencyKey}:after:${existing.processor_ref}:${amountCents}`
        : idempotencyKey,
    },
  );

  const payment = { amount: amountCents / 100, status: "pending", processor_ref: intent.id };
  // The replaced payment's row is moved to the new one, so a fee has one row.
  const { error } = existing
    ? await admin.from("payment_records").update(payment).eq("id", existing.id)
    : await admin.from("payment_records").insert({ ...insertRow, ...payment });
  // 23505: a request made at the same moment has already recorded this same
  // payment, so there is nothing left to write and it can go ahead.
  if (error && error.code !== "23505") {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ clientSecret: intent.client_secret, intentId: intent.id, amount: amountCents / 100 });
}
