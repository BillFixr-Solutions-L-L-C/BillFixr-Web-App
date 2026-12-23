import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  authorizationPreview,
  isUsableDateOfBirth,
  signedAuthorizationText,
  type AuthorizationSubject,
} from "@/lib/hipaaAuthorization";

const MAX_NAME = 200;

type Owned = {
  subject: AuthorizationSubject | null;
  billId: string;
  userId: string;
  missing: string[];
};

// Composes the authorisation from the bill and the profile. The text is
// never taken from the request: a browser may tell us who is signing, not
// what they are signing.
async function subjectForBill(billId: string): Promise<Owned | NextResponse> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { data: bill } = await supabase
    .from("bills")
    .select("id, user_id, provider_name")
    .eq("id", billId)
    .single();
  if (!bill || bill.user_id !== user.id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("name, client_hospital_number")
    .eq("id", user.id)
    .maybeSingle();

  const patientName = (profile?.name ?? "").trim();
  const accountNumber = (profile?.client_hospital_number ?? "").trim();
  const providerName = (bill.provider_name ?? "").trim();

  // An authorisation that names no provider authorises nothing, and one
  // with no account number cannot be matched to a bill by the billing
  // office it is sent to. Both are collected in the information step, so
  // this is a signal to go back there rather than an error.
  const missing = [
    patientName ? null : "patientName",
    providerName ? null : "providerName",
    accountNumber ? null : "accountNumber",
  ].filter((field): field is string => field !== null);

  return {
    billId,
    userId: user.id,
    missing,
    subject: missing.length > 0 ? null : { patientName, providerName, accountNumber, dateOfBirth: "" },
  };
}

async function liveAuthorization(billId: string) {
  const admin = createAdminClient();
  const { data } = await admin
    .from("hipaa_authorizations")
    .select("id, patient_name, patient_dob, signed_at, authorization_text")
    .eq("bill_id", billId)
    .is("revoked_at", null)
    .maybeSingle();
  return data ?? null;
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const owned = await subjectForBill(id);
  if (owned instanceof NextResponse) return owned;

  const existing = await liveAuthorization(id);
  if (existing) {
    return NextResponse.json({
      signed: true,
      signedAt: existing.signed_at,
      patientName: existing.patient_name,
      // The stored text, never a fresh render: a copy that does not match
      // what was signed is not a copy of the authorisation.
      text: existing.authorization_text,
    });
  }

  if (!owned.subject) {
    return NextResponse.json({ signed: false, missing: owned.missing }, { status: 409 });
  }

  return NextResponse.json({
    signed: false,
    patientName: owned.subject.patientName,
    providerName: owned.subject.providerName,
    accountNumber: owned.subject.accountNumber,
    // Shown with the date of birth still blank, because they have not
    // given it yet; the stored copy carries the one they type.
    preview: authorizationPreview(owned.subject),
  });
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "invalid request" }, { status: 400 });

  const patientName = typeof body.patientName === "string" ? body.patientName.trim() : "";
  const dateOfBirth = typeof body.dateOfBirth === "string" ? body.dateOfBirth.trim() : "";

  // Three separate things, all required, and none of them inferred. An
  // authorisation signed by a checkbox alone is not one.
  if (body.agreed !== true) {
    return NextResponse.json({ error: "You must authorize us to act for you." }, { status: 400 });
  }
  if (patientName.length < 2 || patientName.length > MAX_NAME) {
    return NextResponse.json({ error: "Enter your full legal name." }, { status: 400 });
  }
  if (!isUsableDateOfBirth(dateOfBirth)) {
    return NextResponse.json({ error: "Enter your date of birth." }, { status: 400 });
  }

  const owned = await subjectForBill(id);
  if (owned instanceof NextResponse) return owned;

  // Signing twice is the same authorisation, not a second one. A
  // double-submitted form or a retried request returns what is on file
  // rather than colliding with the one-live-per-bill index.
  const existing = await liveAuthorization(id);
  if (existing) {
    return NextResponse.json({ signed: true, signedAt: existing.signed_at, alreadySigned: true });
  }

  if (!owned.subject) {
    return NextResponse.json({ error: "missing case information", missing: owned.missing }, { status: 409 });
  }

  const signedAt = new Date().toISOString();
  const signed = {
    // Their typed name is the signature, so it is what the document says
    // -- not the profile name it was composed from.
    patientName,
    dateOfBirth,
    providerName: owned.subject.providerName,
    accountNumber: owned.subject.accountNumber,
    signedAt,
  };

  const admin = createAdminClient();
  const { error } = await admin.from("hipaa_authorizations").insert({
    bill_id: id,
    user_id: owned.userId,
    patient_name: patientName,
    patient_dob: dateOfBirth,
    provider_name: signed.providerName,
    account_number: signed.accountNumber,
    authorization_text: signedAuthorizationText(signed),
    signed_at: signedAt,
  });
  if (error) {
    // The unique index is the authority on "already signed", so a race
    // that lost ends where the duplicate submit above ends.
    const raced = await liveAuthorization(id);
    if (raced) {
      return NextResponse.json({ signed: true, signedAt: raced.signed_at, alreadySigned: true });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ signed: true, signedAt });
}
