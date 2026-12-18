import crypto from "crypto";
import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendEmail } from "@/lib/email";
import { renderEmailCard, emailParagraph } from "@/lib/emailTemplate";
import { escapeHtml } from "@/lib/html";
import { PUBLIC_EMAILS, fillCopy } from "@/lib/emailCopy";
import { asLanguage, type Language } from "@/lib/language";
import {
  callerAddress,
  checkSignupLimit,
  hashAddress,
  recordSignupAttempt,
  signupHashSecret,
} from "@/lib/signupRateLimit";

// Registration, and the confirmation email that goes with it.
//
// Why this route exists at all: the confirmation email used to be sent by
// GoTrue from supabase/templates/confirmation.html. GoTrue is handed
// .Email, .TokenHash and .SiteURL and nothing else about the person, so it
// cannot pick a language -- one template, one language, whoever is
// reading. A customer who registered in Spanish got the first email
// BillFixr ever sends them in English, and the only fixes available were
// a bilingual template (both languages, every recipient) or a Send Email
// Hook, which needs configuration in the Supabase dashboard.
//
// There is a third way, which is this. admin.generateLink() CREATES the
// user and returns the confirmation token WITHOUT sending anything, so
// the email becomes ours: our template, our sender, and the language the
// person was reading the site in when they typed their address.
//
// Two things were verified against the live project before this was
// written, rather than assumed:
//
//   - generateLink on an address that already exists AND IS CONFIRMED is
//     refused with 422, and the existing password is untouched. So this
//     cannot be used to take over an account by "registering" someone
//     else's address.
//   - generateLink on an address that exists and is NOT confirmed
//     succeeds and updates the credentials. That is exactly what
//     supabase.auth.signUp() already did from the browser, so it is not
//     a change in behaviour -- it is the same semantics, moved.
//
// One thing this did lose: Supabase's own rate limiting on signUp. This
// route holds the service role, so the platform limit does not apply to
// it. That was a known trade when registration moved here, and the bill
// came due -- on 2026-12-18 the project had 600 registrations, 555 of
// which never confirmed the address and never signed in, arriving at a
// flat 10-25 a day across every hour of the clock.
//
// The rows were never the problem. Each of those 555 sent a confirmation
// email from billfixr.com to an address that may not exist, and that is
// the same domain the hospital appeal letters go out on: the cost of
// ignoring this is the deliverability the product runs on. So the limit
// the comment above used to ask for now exists, in
// src/lib/signupRateLimit.ts, with a honeypot beside it.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 8;

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const language = asLanguage(body?.language);

  if (!EMAIL_RE.test(email) || password.length < MIN_PASSWORD || !name) {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }

  const admin = createAdminClient();

  // The honeypot. A field no human ever sees, so anything in it was put
  // there by something filling every input on the page.
  //
  // Answered as though it worked, and deliberately: a bot told its trick
  // failed will try another, while one told it succeeded has no reason
  // to. No account is created and no email is sent, which is the whole
  // point -- the cost being avoided is the confirmation email, not the
  // row.
  const trap = typeof body?.company === "string" ? body.company.trim() : "";

  // Hashed once and reused. Null only when the platform reported no
  // address at all, which should not happen behind Vercel but must not
  // take registration down if it ever does.
  const secret = signupHashSecret();
  const address = callerAddress(request.headers);
  const ipHash = address && secret ? hashAddress(address, secret) : null;

  if (trap) {
    if (ipHash) await recordSignupAttempt(admin, ipHash, "honeypot");
    // Shaped exactly like a real registration, down to the user id.
    //
    // Without the id this answer is distinguishable from the genuine one
    // -- a real signup returns the created user's id and a trapped one
    // would not, which hands a bot a reliable way to detect the trap and
    // start omitting the field. A random id costs nothing: the client
    // only uses it to offer "resend the confirmation", and there is
    // nobody on the other end of this one to ask.
    return NextResponse.json({ ok: true, confirmationSent: true, userId: crypto.randomUUID() });
  }

  if (ipHash) {
    const verdict = await checkSignupLimit(admin, ipHash);
    if (!verdict.allowed) {
      await recordSignupAttempt(admin, ipHash, "rate_limited");
      // 429 with a plain message. This one IS told the truth, because a
      // real person who has genuinely retried several times needs to know
      // waiting will fix it -- and unlike the honeypot, a bot learning it
      // is rate-limited gains nothing it could not measure anyway.
      return NextResponse.json(
        { error: "Too many registration attempts from this connection. Please try again later." },
        { status: 429 },
      );
    }
    await recordSignupAttempt(admin, ipHash, "allowed");
  }
  const { data, error } = await admin.auth.admin.generateLink({
    type: "signup",
    email,
    password,
    options: {
      // The same metadata the browser used to send. The trigger on
      // auth.users copies it onto the profile, which is where
      // communication_language lives from then on.
      data: { name, communication_language: language },
    },
  });

  if (error) {
    // 422 is "this address is already a confirmed account". Answered the
    // same way as success on purpose: a different answer here turns this
    // route into a way of asking whether someone has an account.
    if (error.status === 422) {
      return NextResponse.json({ ok: true, confirmationSent: true });
    }
    // The disposable-domain trigger surfaces as a database error. The
    // client already shows its own message for this; the status is what
    // it keys on.
    console.error("Registration failed for", email, error.message);
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  const tokenHash = data?.properties?.hashed_token;
  if (!tokenHash) {
    console.error("Registration produced no confirmation token for", email);
    return NextResponse.json({ error: "We couldn't start your registration. Please try again." }, { status: 502 });
  }

  await sendConfirmation({ email, tokenHash, language });

  return NextResponse.json({ ok: true, confirmationSent: true, userId: data.user?.id ?? null });
}

export async function sendConfirmation({
  email,
  tokenHash,
  language,
  type = "signup",
}: {
  email: string;
  tokenHash: string;
  language: Language;
  type?: "signup" | "magiclink";
}) {
  const copy = PUBLIC_EMAILS[language].confirm;
  const site = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "") || "https://www.billfixr.com";
  const href = `${site}/auth/confirm?token_hash=${encodeURIComponent(tokenHash)}&type=${type}&next=/welcome`;

  try {
    await sendEmail({
      to: email,
      subject: copy.subject,
      html: renderEmailCard({
        title: copy.subject,
        heading: copy.heading,
        language,
        bodyHtml: emailParagraph(fillCopy(escapeHtml(copy.body), { email: escapeHtml(email) })),
        cta: { text: copy.cta, href },
        footerNote: copy.footer,
      }),
    });
  } catch (err) {
    // The account exists either way. Failing the request would leave
    // someone with an account they were never told how to confirm, and no
    // way to ask again -- the resend route is reached from the screen
    // this one returns.
    console.error("Confirmation email failed for", email, err);
  }
}
