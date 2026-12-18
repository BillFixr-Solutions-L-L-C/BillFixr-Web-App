import type { AutomationNegotiation, AutomationNegotiationStatus } from "@/types/automation-engine";
import type { Language } from "@/lib/language";
import { SUMMARIES_ES } from "@/lib/negotiationStatus.es";
import { MAX_FOLLOW_UPS } from "@/lib/followUpSchedule";

// Turns the engine's status into something a customer can read.
//
// The engine's names are written for the engine ("DISPATCHED",
// "PROVIDER_NO_ERROR"), and several describe our side of the work rather
// than theirs. Every one of the 16 is mapped here on purpose: an
// unmapped status would otherwise reach the customer raw, and a default
// like "In progress" would quietly hide the ones that mean the case has
// stopped.

export type NegotiationTone = "working" | "attention" | "good" | "done";

export type NegotiationSummary = {
  label: string;
  detail: string;
  tone: NegotiationTone;
};

const SUMMARIES: Record<AutomationNegotiationStatus, NegotiationSummary> = {
  DISPATCHED: {
    label: "Letter sent",
    detail: "We've written to the provider's billing department and are waiting on their reply.",
    tone: "working",
  },
  IN_REVIEW: {
    // Said "Under review by the provider / The provider has the dispute
    // and is reviewing it" until 2026-11-25, which had it backwards. The
    // engine only ever sets this on an inbound reply it could not sort
    // into a more specific category, so the provider has written back and
    // it is us doing the reading.
    label: "Reply received",
    detail: "The provider has written back. We're reading their response and will tell you what it means.",
    tone: "working",
  },
  REPLY_RECEIVED: {
    label: "Reply received",
    detail: "The provider has written back. We're reading their response.",
    tone: "working",
  },
  COUNTER_OFFER_SENT: {
    label: "Counter-offer sent",
    detail: "We've countered the provider's position and are waiting on their reply.",
    tone: "working",
  },
  COUNTER_OFFER_RECEIVED: {
    label: "Counter-offer received",
    detail: "The provider has made an offer. We're reviewing whether to accept or push further.",
    tone: "working",
  },
  DISPUTE_ESCALATION: {
    label: "Escalated",
    detail: "The provider rejected the dispute, so we've escalated it with a formal rebuttal.",
    tone: "working",
  },
  PROVIDER_NO_ERROR: {
    label: "Provider disputes the findings",
    detail: "The provider says the bill is correct. We're preparing the next step.",
    tone: "attention",
  },
  FINANCIAL_ASSISTANCE_REQUIRED: {
    label: "Financial assistance needed",
    detail: "The provider has pointed us to their financial assistance process. This may need something from you.",
    tone: "attention",
  },
  ITEMIZED_BILL_RECEIVED: {
    label: "Itemised bill received",
    detail: "The provider sent a full line-by-line bill. We're auditing it.",
    tone: "working",
  },
  HIPAA_AUTH_PENDING: {
    label: "Authorisation needed",
    detail: "The provider wants written authorisation from you before they'll discuss the bill.",
    tone: "attention",
  },
  HOSPITAL_ACCEPTED: {
    label: "Provider accepted",
    detail: "The provider has agreed to a reduction. We're confirming the figures.",
    tone: "good",
  },
  HELD_FOR_REVIEW: {
    label: "With our team",
    detail: "A member of our team is reviewing this case before the next message goes out.",
    tone: "attention",
  },
  SETTLEMENT_AGREED: {
    label: "Reduction agreed",
    detail: "The reduction is agreed. We've asked the provider for the corrected bill.",
    tone: "good",
  },
  AWAITING_COMPLETION_FEE: {
    label: "Ready to finish",
    detail: "Your corrected bill is ready. It unlocks once the fee is paid.",
    tone: "good",
  },
  COMPLETED: {
    label: "Complete",
    detail: "The corrected bill is yours to download.",
    tone: "done",
  },
  CLOSED_PROVIDER_DISPUTED: {
    label: "Closed — provider disputes the findings",
    // The same care as CLOSED_NO_RESPONSE below: "you owe nothing" is
    // about the BillFixr fee, never the hospital's bill. A customer told
    // their provider refused the dispute must not read this as the debt
    // having gone away.
    detail:
      "Your provider replied and maintains the bill is correct, so we've closed the case. " +
      "You owe us nothing further — our fee is a share of what we save you, and there was no reduction. " +
      "Your full record is on your dashboard: the dispute we sent, everything they said, and the dates. " +
      "It is yours to download and to use if you take this further with the provider, an insurer, " +
      "a regulator, or an adviser of your own.",
    tone: "attention",
  },
  CLOSED_NO_RESPONSE: {
    label: "Closed — no response",
    // "You owe nothing" used to stand alone here, and it is the most
    // consequential sentence on this screen. It means no further BillFixr
    // fee -- the success fee is a share of the reduction, and silence
    // produces no reduction. A customer whose provider ignored the
    // dispute could reasonably read the bare version as "my medical bill
    // is cancelled", which is the opposite of true and the worst possible
    // thing for this product to imply. Spelled out rather than trusted to
    // context, and spelled out before it was translated into a second
    // language where the ambiguity would have been copied.
    detail:
      "The provider never replied, so we've closed this case. You owe us nothing further - " +
      "our fee is a share of what we save you, and there was no reduction. Your bill from the provider still stands.",
    tone: "attention",
  },
};

/**
 * What this status means, for the customer, in their language.
 *
 * `language` is the CUSTOMER's communication language -- taken from the
 * profile, never from the display cookie. This sentence is our account of
 * what the provider said, which is exactly the thing that has to arrive
 * in the language they chose when they signed up.
 *
 * Untranslated, deliberately: the provider's own reply, the letters we
 * send them, and the corrected bill. Only the account of them moves.
 */
export function describeNegotiationStatus(
  status: string,
  language: Language = "en",
): NegotiationSummary {
  const english = SUMMARIES[status as AutomationNegotiationStatus] ?? {
    // Reached only if the engine adds a status this app hasn't been
    // taught. Says nothing it cannot support rather than guessing.
    label: "In progress",
    detail: "We're working on this case.",
    tone: "working" as NegotiationTone,
  };
  if (language !== "es") return english;

  // Overlaid on the English entry rather than replacing it, so `tone`
  // comes from one place and a status that has no Spanish yet still
  // renders -- in English, which is readable, rather than blank.
  const spanish = SUMMARIES_ES[status as AutomationNegotiationStatus];
  return spanish ? { ...english, ...spanish } : english;
}

// Whether the provider has actually written back, which decides if the
// customer sees the "response" view or is still waiting.
//
// This replaced `cases.status === 'response_received'`, which only the
// (dev) simulate button ever set — so the one thing that moved a case to
// "the provider replied" was the customer clicking a button themselves.
// The engine knows the real answer because it reads the provider's email.
//
// All 16 are listed, as everywhere else in this file: a default here
// would either claim a reply that never came or hide one that did.
//
// IN_REVIEW and HIPAA_AUTH_PENDING were false here and that was wrong.
// Both are set in exactly one place in the engine -- the handler that
// processes an INBOUND provider email (engine/negotiator.py, status_map)
// -- so neither can occur unless the provider has written back.
// IN_REVIEW is that handler's fallback, used when the reply is a general
// inquiry or the classifier does not recognise it; HIPAA_AUTH_PENDING is
// the provider asking the customer for written authorisation.
//
// What it cost, found 2026-11-25: three live cases sat at letter_sent
// with replies the engine had already read and filed -- the oldest from
// 16 November, nine days earlier. The reply showed on the website,
// because the case screen renders the negotiation's own thread, so the
// customer could see it while never being told it had arrived. No
// in-app notification, no "Your provider responded" email, and the case
// stayed in "waiting for a reply" long after one came.
// HIPAA_AUTH_PENDING is the worse of the two: it is a request for
// something only the customer can give, so an unannounced one stalls the
// case indefinitely.
//
// The two that remain false are the ones the engine sets without any
// inbound mail: DISPATCHED when the letter goes out (database.py, at
// creation), and CLOSED_NO_RESPONSE on an explicit closure for silence.
const PROVIDER_RESPONDED: Record<AutomationNegotiationStatus, boolean> = {
  DISPATCHED: false,
  CLOSED_NO_RESPONSE: false,
  // True, unlike the line above: this ending can only be reached from a
  // reply. The two closures are opposites in exactly this respect.
  CLOSED_PROVIDER_DISPUTED: true,
  IN_REVIEW: true,
  HIPAA_AUTH_PENDING: true,
  REPLY_RECEIVED: true,
  COUNTER_OFFER_RECEIVED: true,
  // We only counter something they said, so a counter-offer going out
  // means one came in.
  COUNTER_OFFER_SENT: true,
  DISPUTE_ESCALATION: true,
  PROVIDER_NO_ERROR: true,
  FINANCIAL_ASSISTANCE_REQUIRED: true,
  ITEMIZED_BILL_RECEIVED: true,
  HOSPITAL_ACCEPTED: true,
  HELD_FOR_REVIEW: true,
  SETTLEMENT_AGREED: true,
  AWAITING_COMPLETION_FEE: true,
  COMPLETED: true,
};

export function providerHasResponded(status: string): boolean {
  // An unknown status is treated as "not yet": claiming a reply we cannot
  // substantiate is the worse of the two errors.
  return PROVIDER_RESPONDED[status as AutomationNegotiationStatus] ?? false;
}

// The savings the provider has actually agreed to, which is not the same
// as the audit's estimate and must never be shown as if it were. Null
// until a settlement exists.
//
// Measured against what the PATIENT owed, not the gross charges.
//
// This used to subtract the settlement from `total_billed`, and that was
// wrong by a factor of five on the first real settlement: a $1,818.13
// bill where insurance had already paid all but $428.13, settled at
// $112.49. The customer saved $316.04. The old sum reported $1,705.64 and
// put it on their screen as "saved".
//
// It is not only a display error. The success fee is a share of this
// number, so the overstatement would have billed the customer more than
// the whole reduction was worth. A fee that exceeds the saving is the one
// outcome this product cannot produce.
//
// `original_balance_due` is what the engine seeds from the bill's
// patient_due. It falls back to `total_billed` only for a negotiation
// created before the engine recorded it -- the old behaviour, kept only
// where there is genuinely nothing better, never preferred.
export function patientBalance(
  negotiation: Pick<AutomationNegotiation, "total_billed" | "original_balance_due">,
): number {
  const owed = negotiation.original_balance_due;
  return typeof owed === "number" && Number.isFinite(owed) && owed > 0 ? owed : negotiation.total_billed;
}

export function agreedSavings(
  negotiation: Pick<AutomationNegotiation, "total_billed" | "original_balance_due" | "settled_amount">,
): number | null {
  if (negotiation.settled_amount == null) return null;
  // Rounded to the cent: this feeds a Stripe charge, and binary floating
  // point turns 428.53 - 112.49 into 316.04000000000002.
  const saved = Math.round((patientBalance(negotiation) - negotiation.settled_amount) * 100) / 100;
  return saved > 0 ? saved : null;
}

// SYSTEM messages are the engine's notices for the client; OUTBOUND and
// INBOUND are the emails between us and the provider.
export function clientNotices(negotiation: Pick<AutomationNegotiation, "messages">) {
  return (negotiation.messages ?? []).filter((m) => m.direction === "SYSTEM");
}

/** How many follow-ups the engine sends before a case may be given up on. */
// The whole chase sequence, so "have we finished chasing" is one fact
// rather than a number repeated in three files. Two follow-ups, 72 hours
// and then four days -- see src/lib/followUpCadence.ts.
export const REQUIRED_FOLLOW_UPS = MAX_FOLLOW_UPS;

export type NoResponseCloseCheck =
  | { closable: true; followUpsSent: number }
  | {
      closable: false;
      reason: "provider_responded" | "follow_ups_incomplete" | "already_finished";
      followUpsSent: number;
    };

/**
 * Whether a case may be closed for non-response.
 *
 * One function because two places need the answer and they must not
 * drift: the admin screen, deciding whether to offer the button, and the
 * route, enforcing it. A screen that offers a close the route refuses is
 * worse than no button -- the engine applies no guard of its own, so this
 * is the whole of the rule.
 *
 * Both conditions matter. Without the first, an admin could close a case
 * mid-negotiation and we would tell the customer their provider ignored
 * them when it had not. Without the second, we would give up on a
 * provider that was merely slow.
 */
export function canCloseForNoResponse(
  negotiation: Pick<AutomationNegotiation, "status" | "cadence_step">,
  caseStatus: string,
  isFinished: (status: string) => boolean,
): NoResponseCloseCheck {
  const followUpsSent = Number(negotiation.cadence_step ?? 0);

  if (isFinished(caseStatus) || negotiation.status === "CLOSED_NO_RESPONSE" || negotiation.status === "CLOSED_PROVIDER_DISPUTED") {
    return { closable: false, reason: "already_finished", followUpsSent };
  }
  if (providerHasResponded(negotiation.status)) {
    return { closable: false, reason: "provider_responded", followUpsSent };
  }
  if (!Number.isFinite(followUpsSent) || followUpsSent < REQUIRED_FOLLOW_UPS) {
    return { closable: false, reason: "follow_ups_incomplete", followUpsSent: Number.isFinite(followUpsSent) ? followUpsSent : 0 };
  }
  return { closable: true, followUpsSent };
}

export type DisputedCloseCheck =
  | { closable: true }
  | { closable: false; reason: "provider_silent" | "already_finished" };

/**
 * Whether a case may be closed because the provider answered and refused.
 *
 * The mirror image of canCloseForNoResponse above, and deliberately a
 * separate rule rather than a flag on it: the two closures tell the
 * customer opposite stories, and the guard that matters is the opposite
 * one. There is no follow-up count here -- chasing is what you do when
 * nobody answers, and someone answered.
 *
 * Asked for on 2026-12-15, for the case that goes back and forth until a
 * person decides it is not going anywhere. Until then `closed_no_errors`
 * existed as a status with customer-facing copy and nothing in the
 * product could ever write it.
 */
export function canCloseAsDisputed(
  negotiation: Pick<AutomationNegotiation, "status">,
  caseStatus: string,
  isFinished: (status: string) => boolean,
): DisputedCloseCheck {
  if (
    isFinished(caseStatus) ||
    negotiation.status === "CLOSED_NO_RESPONSE" ||
    negotiation.status === "CLOSED_PROVIDER_DISPUTED"
  ) {
    return { closable: false, reason: "already_finished" };
  }
  // The whole guard. Closing a silent case this way would tell the
  // customer their provider refused the dispute when the provider has
  // said nothing at all.
  if (!providerHasResponded(negotiation.status)) {
    return { closable: false, reason: "provider_silent" };
  }
  return { closable: true };
}
