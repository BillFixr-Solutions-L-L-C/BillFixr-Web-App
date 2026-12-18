import crypto from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

// Who gets a nudge, and when.
//
// Asked for 2026-12-18: "can we still do sending email to clients in
// intervals ... like those it's been a month or 3 months we see".
//
// The audience is narrower than it sounds, and deliberately. On the day
// this was written the project had 600 accounts and 593 of them had never
// created a case -- but 555 had never confirmed their email address or
// signed in even once, which is a bot, not a lapsed customer. Mailing all
// 593 would have been a bulk send from billfixr.com, mostly to addresses
// nobody has ever proved exist, and billfixr.com is the domain the
// hospital appeal letters go out on. The real list was 37 people.
//
// So eligibility requires a CONFIRMED address, always, with no flag to
// turn that off. See scripts/qa/_signupaudit.mjs.

export type ReengagementStage = "month_1" | "month_3";

/** Days after registration each nudge is due. */
export const REENGAGEMENT_STAGES: { stage: ReengagementStage; afterDays: number }[] = [
  { stage: "month_1", afterDays: 30 },
  { stage: "month_3", afterDays: 90 },
];

/**
 * The stage this person is due, or null.
 *
 * The LATEST stage they qualify for, not the earliest. Someone who
 * registered four months ago and has had nothing gets the three-month
 * message once -- not the one-month message now and the three-month
 * message in sixty days, which would read as a system that had only just
 * noticed them.
 */
export function stageDue(
  registeredAt: string,
  alreadySent: ReengagementStage[],
  now: Date = new Date(),
): ReengagementStage | null {
  const start = Date.parse(registeredAt);
  if (!Number.isFinite(start)) return null;
  const days = (now.getTime() - start) / 86_400_000;

  for (const { stage, afterDays } of [...REENGAGEMENT_STAGES].reverse()) {
    if (days >= afterDays && !alreadySent.includes(stage)) {
      // Nothing is owed if a LATER stage has already gone out: that would
      // mean going backwards through the sequence.
      const laterSent = REENGAGEMENT_STAGES.filter((s) => s.afterDays > afterDays).some((s) =>
        alreadySent.includes(s.stage),
      );
      return laterSent ? null : stage;
    }
  }
  return null;
}

export type ReengagementCandidate = {
  id: string;
  email: string;
  name: string | null;
  created_at: string;
  communication_language: string | null;
};

/**
 * Whether this account may be sent a nudge at all.
 *
 * Every condition is a veto, and `emailConfirmed` is the one that matters
 * most: an unconfirmed address has never been proved to exist, and mailing
 * it risks a bounce against the domain that carries the appeal letters.
 */
export function mayNudge(account: {
  emailConfirmed: boolean;
  hasEverUsed: boolean;
  optedOut: boolean;
}): boolean {
  return account.emailConfirmed && !account.hasEverUsed && !account.optedOut;
}

// --- the unsubscribe link -------------------------------------------------
//
// It has to work for someone who is not signed in. A person who never used
// the service will not log in to stop the email -- they will mark it as
// spam instead, which costs the sending domain far more than the
// unsubscribe ever could. So the link carries its own proof.

export function unsubscribeToken(userId: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(`reengagement:${userId}`).digest("hex");
}

/**
 * Constant-time comparison, so the token cannot be guessed a byte at a
 * time by measuring how long the check takes. The stakes here are low --
 * the worst a forged token does is unsubscribe someone else from
 * promotional mail -- but timing-safe comparison is the same one line.
 */
export function unsubscribeTokenValid(userId: string, token: string, secret: string): boolean {
  const expected = unsubscribeToken(userId, secret);
  if (token.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

export function unsubscribeUrl(userId: string, secret: string, origin: string): string {
  return `${origin}/api/email/unsubscribe?u=${encodeURIComponent(userId)}&t=${unsubscribeToken(userId, secret)}`;
}

export function reengagementSecret(): string | null {
  // Same reasoning as the signup hash: no constant fallback, because a
  // constant key is the same as no key.
  return process.env.EMAIL_LINK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
}

/** Records the send. The unique constraint is what actually prevents a
 *  duplicate; this reports whether this caller was the one that won. */
export async function recordNudge(
  admin: SupabaseClient,
  userId: string,
  stage: ReengagementStage,
): Promise<boolean> {
  const { error } = await admin.from("reengagement_sends").insert({ user_id: userId, stage });
  if (!error) return true;
  // 23505 is unique_violation: another run already sent this stage. Not an
  // error worth logging as one -- it is the guard working.
  if (error.code !== "23505") console.error("Could not record re-engagement send:", error.message);
  return false;
}
