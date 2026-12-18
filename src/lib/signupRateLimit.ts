import crypto from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

// The limit the registration route has been asking for in a comment since
// the day it was written.
//
// Registration used to call supabase.auth.signUp() from the browser,
// which Supabase rate-limits itself. Moving it server-side -- so the
// confirmation email could go out in the customer's own language --
// handed the door to a caller holding the service role, and the platform
// limit stopped applying. See src/app/api/auth/register/route.ts.
//
// Measured on 2026-12-18, before this existed: 600 registrations, 555 of
// which never confirmed their address and never signed in, arriving at a
// flat 10-25 a day across every hour of the clock. The cost is not the
// rows -- it is 555 confirmation emails sent from billfixr.com to
// addresses that may not exist, spending the sending reputation that the
// hospital letters depend on.

/** Attempts allowed from one caller per window before refusal. */
export const SIGNUP_ATTEMPTS_PER_HOUR = 3;
export const SIGNUP_ATTEMPTS_PER_DAY = 8;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * The caller's address, as the platform reports it.
 *
 * x-forwarded-for is a client-settable header everywhere except behind a
 * proxy that overwrites it, which is what Vercel does -- it appends the
 * real peer and the platform's own value is the LAST entry, not the
 * first. Taking the first would let anyone set their own identity and
 * defeat the limit by sending a different one each time.
 */
export function callerAddress(headers: Headers): string | null {
  const real = headers.get("x-real-ip");
  if (real?.trim()) return real.trim();
  const forwarded = headers.get("x-forwarded-for");
  if (!forwarded) return null;
  const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

/**
 * A keyed digest of the address, which is what gets stored.
 *
 * Keyed, not a bare SHA-256: the whole IPv4 space is four billion values,
 * so an unkeyed hash of an address is reversible by anyone willing to
 * spend an afternoon enumerating it. The key is a server-only secret, so
 * the stored value identifies a repeat caller to us and nobody else.
 */
export function hashAddress(address: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(address).digest("hex");
}

export function signupHashSecret(): string | null {
  // A dedicated salt if one is set, otherwise the service role key, which
  // is already server-only and already required for this route to work at
  // all. Deliberately NOT a hardcoded fallback: a constant key is the
  // same as no key.
  return process.env.SIGNUP_IP_SALT || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
}

export type SignupLimitVerdict =
  | { allowed: true }
  | { allowed: false; reason: "hourly" | "daily"; attempts: number };

/**
 * Whether this caller may register, counting their recent attempts.
 *
 * Fails OPEN on a database error, and that is deliberate. The failure
 * this guards against is a flood of signups that cost us deliverability;
 * the failure of being too strict is a real patient with a medical bill
 * being told they cannot make an account. Of the two, letting a bot
 * through while the database is unreachable is much the cheaper mistake.
 */
export async function checkSignupLimit(
  admin: SupabaseClient,
  ipHash: string,
  now: Date = new Date(),
): Promise<SignupLimitVerdict> {
  const { data, error } = await admin
    .from("signup_attempts")
    .select("created_at")
    .eq("ip_hash", ipHash)
    .gte("created_at", new Date(now.getTime() - DAY_MS).toISOString())
    .order("created_at", { ascending: false })
    .limit(SIGNUP_ATTEMPTS_PER_DAY + 1);

  if (error) {
    console.error("Signup rate limit check failed, allowing through:", error.message);
    return { allowed: true };
  }

  const stamps = (data ?? [])
    .map((row) => Date.parse(row.created_at as string))
    .filter((at) => Number.isFinite(at));

  if (stamps.length >= SIGNUP_ATTEMPTS_PER_DAY) {
    return { allowed: false, reason: "daily", attempts: stamps.length };
  }

  const recent = stamps.filter((at) => at >= now.getTime() - HOUR_MS);
  if (recent.length >= SIGNUP_ATTEMPTS_PER_HOUR) {
    return { allowed: false, reason: "hourly", attempts: recent.length };
  }

  return { allowed: true };
}

/** Records the attempt. Never throws: a failed write must not cost a real
 *  customer their registration. */
export async function recordSignupAttempt(
  admin: SupabaseClient,
  ipHash: string,
  outcome: "allowed" | "rate_limited" | "honeypot",
): Promise<void> {
  const { error } = await admin.from("signup_attempts").insert({ ip_hash: ipHash, outcome });
  if (error) console.error("Could not record signup attempt:", error.message);
}
