import { providerHasResponded } from "@/lib/negotiationStatus";
import type { AutomationNegotiation } from "@/types/automation-engine";
import {
  MAX_FOLLOW_UPS,
  MAX_PROMISE_CHASES,
  PROMISED_REPLY_DAYS,
  PROMISED_REVISED_BILL_DAYS,
  gapHoursAfter,
} from "@/lib/followUpSchedule";

// The statuses where the ball is in the PROVIDER's court, and what they
// owe us at each. Mirrors PROMISED_REPLY_STATUSES /
// PROMISED_REVISED_BILL_STATUSES in
// services/automation-engine/engine/negotiator.py, which documents why
// COUNTER_OFFER_RECEIVED, ITEMIZED_BILL_RECEIVED, HELD_FOR_REVIEW,
// FINANCIAL_ASSISTANCE_REQUIRED and HIPAA_AUTH_PENDING are in neither.
//
// HIPAA_AUTH_PENDING left this set on 2026-12-23. The provider has asked
// for written authorisation from the patient, so the ball is in our
// court, and the chase letter asks them for a statement, documentation
// or a decision -- all of which they may withhold until that
// authorisation is on file. The engine answers that request once
// instead; see answer_authorisation_request in engine/negotiator.py.
const PROMISED_REPLY_STATUSES = new Set([
  "IN_REVIEW",
  "REPLY_RECEIVED",
  "COUNTER_OFFER_SENT",
  "DISPUTE_ESCALATION",
  "PROVIDER_NO_ERROR",
]);

const PROMISED_REVISED_BILL_STATUSES = new Set(["HOSPITAL_ACCEPTED", "SETTLEMENT_AGREED"]);

// Re-exported so callers keep importing the cadence from one place.
export {
  FOLLOW_UP_GAP_HOURS,
  FORCE_COMPLETE_AFTER_HOURS,
  MAX_FOLLOW_UPS,
  MAX_PROMISE_CHASES,
  PROMISED_REPLY_DAYS,
  PROMISED_REVISED_BILL_DAYS,
  gapHoursAfter,
} from "@/lib/followUpSchedule";

// Decides whether a negotiation is due its next follow-up.
//
// Why this lives here and not in the engine: the engine has two halves and
// only one of them checks the clock.
//
//   - `autopilot_loop()` in server.py runs every 60s, calls `_cadence_due()`
//     to check the 72-hour gap, and ticks when it has elapsed.
//   - `POST /api/negotiations/{id}/cadence/tick`, the public endpoint, checks
//     the status and the review hold but **not the clock**. It increments
//     and sends.
//
// So anything calling that endpoint on a schedule must bring its own gap
// check, or a daily cron sends a follow-up every day instead of every three.
// This is that check, kept deliberately identical in rule to `_cadence_due`.
//
// Why the endpoint has to be called at all, when the engine already has a
// loop: both of the engine's loops are `asyncio.create_task` in-process, and
// Render's free tier spins the service down after ~15 minutes idle. They die
// with it. A "72-hour follow-up" therefore fires whenever the engine next
// happens to be awake, which is whenever something calls it.

export type CadenceDecision =
  | { due: true; nextStep: number }
  | {
      due: false;
      reason:
        | "provider_responded"
        | "follow_ups_exhausted"
        | "nothing_sent_yet"
        | "too_soon";
      /** Whole hours since the last outbound message, when that is why. */
      hoursSinceLastSend?: number;
    };

type CadenceInput = Pick<AutomationNegotiation, "status" | "cadence_step" | "messages">;

/**
 * Whether the provider is due another chase.
 *
 * The gap is measured from the **last outbound message**, not from the case
 * opening, so a counter-offer we sent yesterday resets the clock exactly as
 * the engine's own loop does.
 */
export function followUpDecision(
  negotiation: CadenceInput,
  now: Date = new Date(),
): CadenceDecision {
  // Checked first: chasing a provider that has already written back is the
  // worst of the failure modes, and the cheapest to rule out.
  if (providerHasResponded(negotiation.status)) {
    return { due: false, reason: "provider_responded" };
  }

  const sent = Number(negotiation.cadence_step ?? 0);
  if (sent >= MAX_FOLLOW_UPS) {
    return { due: false, reason: "follow_ups_exhausted" };
  }

  const outbound = (negotiation.messages ?? []).filter((m) => m?.direction === "OUTBOUND");
  if (outbound.length === 0) {
    // Nothing has gone out, so there is nothing to follow up on. A tick
    // here would send "follow-up #1" to a provider that never got the
    // dispute letter.
    return { due: false, reason: "nothing_sent_yet" };
  }

  // Sorted rather than assuming the last element is the newest: this list
  // comes off the wire and its order is not part of the contract.
  const latest = outbound.reduce((newest, message) => {
    const at = Date.parse(message.created_at);
    return Number.isFinite(at) && at > newest ? at : newest;
  }, Number.NEGATIVE_INFINITY);

  if (!Number.isFinite(latest)) {
    // Every timestamp was unreadable. Treated as not due: sending a letter
    // to a hospital off a date we could not parse is not a risk worth
    // taking, and the next run gets another chance.
    return { due: false, reason: "nothing_sent_yet" };
  }

  const hoursSinceLastSend = Math.floor((now.getTime() - latest) / 3_600_000);
  if (hoursSinceLastSend < gapHoursAfter(sent)) {
    return { due: false, reason: "too_soon", hoursSinceLastSend };
  }

  return { due: true, nextStep: sent + 1 };
}

/**
 * What a provider owes us at a given status, or null when they owe
 * nothing.
 *
 * Kept identical to promise_kind() in
 * services/automation-engine/engine/negotiator.py. There is a test that
 * reads the Python and asserts both halves list the same statuses, for
 * the same reason the PROVIDER_RESPONDED pair has one: a drift here is
 * invisible until a hospital is chased on the wrong clock, or not at all.
 */
export function promiseKind(status: string): "reply" | "revised_bill" | null {
  if (PROMISED_REVISED_BILL_STATUSES.has(status)) return "revised_bill";
  if (PROMISED_REPLY_STATUSES.has(status)) return "reply";
  return null;
}

export function promiseWindowDays(status: string): number | null {
  const kind = promiseKind(status);
  if (kind === "revised_bill") return PROMISED_REVISED_BILL_DAYS;
  if (kind === "reply") return PROMISED_REPLY_DAYS;
  return null;
}

export type PromiseChaseDecision =
  | { due: true; kind: "reply" | "revised_bill"; nextStep: number; daysWaited: number }
  | {
      due: false;
      reason: "nothing_outstanding" | "chases_exhausted" | "too_soon" | "no_activity";
      kind?: "reply" | "revised_bill";
      daysWaited?: number;
    };

/**
 * Whether a provider who replied and then went quiet is due a chase.
 *
 * The counterpart to followUpDecision above, and deliberately separate.
 * followUpDecision refuses the moment `providerHasResponded` is true,
 * which is correct for the letter it drives -- "we have not heard from
 * you" is false as soon as they write. But that made a reply a permanent
 * exemption from every chase, so a hospital that said it would come back
 * to us and never did was chased by nothing at all.
 *
 * Asked for on 2026-12-18. The question is not "did they reply?" but "do
 * they owe us something, and is it late?".
 *
 * The clock runs from the last message on the thread in EITHER
 * direction: a counter-offer we sent this morning restarts their window,
 * and the settlement letter that asks for the corrected bill is the thing
 * the 14 days are measured from, not the acceptance that preceded it.
 */
export function promiseChaseDecision(
  negotiation: Pick<AutomationNegotiation, "status" | "messages" | "promise_chase_step">,
  now: Date = new Date(),
): PromiseChaseDecision {
  const kind = promiseKind(negotiation.status);
  if (!kind) {
    return { due: false, reason: "nothing_outstanding" };
  }

  const sent = Number(negotiation.promise_chase_step ?? 0);
  if (Number.isFinite(sent) && sent >= MAX_PROMISE_CHASES) {
    return { due: false, reason: "chases_exhausted", kind };
  }

  const stamps = (negotiation.messages ?? [])
    .map((message) => Date.parse(message?.created_at ?? ""))
    .filter((at) => Number.isFinite(at));
  if (stamps.length === 0) {
    // No readable timestamp anywhere on the thread. Not due, for the
    // reason followUpDecision gives: a letter to a hospital off a date we
    // could not parse is not a risk worth taking, and the next run gets
    // another chance.
    return { due: false, reason: "no_activity", kind };
  }

  const latest = Math.max(...stamps);
  const daysWaited = Math.floor((now.getTime() - latest) / 86_400_000);
  const window = promiseWindowDays(negotiation.status) ?? Number.POSITIVE_INFINITY;
  if (daysWaited < window) {
    return { due: false, reason: "too_soon", kind, daysWaited };
  }

  return { due: true, kind, nextStep: (Number.isFinite(sent) ? sent : 0) + 1, daysWaited };
}
