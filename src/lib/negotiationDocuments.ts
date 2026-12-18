import type { AutomationMessage, AutomationNegotiation } from "@/types/automation-engine";
import type { CaseDocumentType } from "@/lib/caseDocuments";

// The letters the engine sends, and the replies it receives, as things a
// person can actually open.
//
// Both halves of this were invisible before (reported 2026-12-18):
//
//   - The admin case screen said "provider has responded" and showed
//     nothing, because the only provider reply it looked for was an
//     uploaded `provider_response` FILE. The reply text lives in the
//     engine's own message store and nothing rendered it.
//   - The customer's flow said "we have asked for the itemized bill and
//     the documentation for each disputed item" with no document behind
//     it, because the engine's rebuttal is a message in that same store
//     and nothing wrote it into `case_documents`. The "Follow Up Letter"
//     row stayed greyed out forever while the letter itself sat in an
//     inbox at the hospital.
//
// Neither is a storage problem. The letters exist and they were sent --
// they were simply never surfaced.

/**
 * Outbound engine events that produced a real letter to the provider, and
 * the `case_documents` row each one stands in for.
 *
 * The slot matters: a case document list renders a greyed-out placeholder
 * for every type nobody has uploaded yet, and a letter the engine already
 * sent must fill that placeholder rather than appear beside it. A letter
 * with no slot (`null`) is a row of its own -- there is no upload type for
 * a counter-offer, because no human has ever had to file one.
 */
export const ENGINE_LETTERS: Record<string, { label: string; slot: CaseDocumentType | null }> = {
  // "We have asked for the itemized bill and the documentation for each
  // disputed item" -- the letter behind that sentence.
  DISPUTE_REBUTTAL: { label: "Follow Up Letter", slot: "follow_up_letter" },
  PROMISE_CHASE: { label: "Follow Up Letter", slot: "follow_up_letter" },
  SETTLEMENT_ACCEPTED: { label: "Acknowledgement Sent", slot: "acknowledgement_sent" },
  COUNTER_OFFER_AUTOPILOT: { label: "Counter-Offer Letter", slot: null },
  // Sent by an admin from the case screen rather than by autopilot. It
  // carries `type` where every other event carries `event` -- see
  // `engineEvent` below.
  PATIENT_COUNTER_OFFER: { label: "Counter-Offer Letter", slot: null },
  REVISED_BILL_CORRECTION_REQUESTED: { label: "Correction Requested", slot: null },
};

// The cadence follow-ups are numbered -- FOLLOW_UP_1_SENT, FOLLOW_UP_2_SENT
// -- so they are matched by shape rather than listed.
const FOLLOW_UP_EVENT = /^FOLLOW_UP_\d+_SENT$/;

/**
 * The engine's name for what a message was.
 *
 * Two keys, because the engine itself is inconsistent: autopilot writes
 * `{"event": "..."}` and the admin counter-offer endpoint writes
 * `{"type": "PATIENT_COUNTER_OFFER"}`. Reading only `event` silently
 * dropped the one letter an admin sends by hand.
 */
export function engineEvent(message: AutomationMessage): string {
  const analysis = message.analysis as { event?: unknown; type?: unknown } | null | undefined;
  if (typeof analysis?.event === "string") return analysis.event;
  if (typeof analysis?.type === "string") return analysis.type;
  return "";
}

export function engineLetterLabel(message: AutomationMessage): string | null {
  return engineLetterKind(message)?.label ?? null;
}

function engineLetterKind(message: AutomationMessage): { label: string; slot: CaseDocumentType | null } | null {
  // Only a letter the engine recorded as actually sent. A draft is not a
  // document -- see the appeal letter, which was shown as available and
  // clickable from the moment the AI wrote a draft, long before the
  // customer had pressed anything and long before a provider saw it.
  if (message.direction !== "OUTBOUND" || message.status !== "SENT") return null;
  const event = engineEvent(message);
  if (!event) return null;
  if (FOLLOW_UP_EVENT.test(event)) return { label: "Follow Up Letter", slot: "follow_up_letter" };
  return ENGINE_LETTERS[event] ?? null;
}

export type EngineLetter = {
  id: string;
  label: string;
  slot: CaseDocumentType | null;
  event: string;
  subject: string | null;
  sentAt: string;
};

/** Every letter the engine has actually sent on this case, oldest first. */
export function engineLetters(
  negotiation: Pick<AutomationNegotiation, "messages"> | null | undefined,
): EngineLetter[] {
  if (!negotiation?.messages?.length) return [];
  const letters: EngineLetter[] = [];
  for (const message of negotiation.messages) {
    const kind = engineLetterKind(message);
    if (!kind) continue;
    letters.push({
      id: message.id,
      label: kind.label,
      slot: kind.slot,
      event: engineEvent(message),
      subject: message.subject || null,
      sentAt: message.created_at,
    });
  }
  return letters.sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt));
}

export type ProviderReply = {
  id: string;
  from: string | null;
  subject: string | null;
  body: string;
  receivedAt: string;
  /** What the engine made of it when it classified the reply. */
  category: string | null;
  /** What the engine proposed doing about it, where it said. */
  recommendedAction: string | null;
};

/**
 * What the provider actually wrote, newest first.
 *
 * Newest first because a case with five rounds on it is read from the
 * top: what an admin needs is the latest position, not the opening one.
 *
 * A reply that carried a revised bill has a placeholder for a body -- the
 * engine substitutes one deliberately, because the corrected bill stays
 * locked until the completion fee is paid. That is the real content of
 * that message and it is passed through as-is rather than hidden, so the
 * screen says why there is nothing to read instead of showing a blank.
 */
export function providerReplies(
  negotiation: Pick<AutomationNegotiation, "messages"> | null | undefined,
): ProviderReply[] {
  if (!negotiation?.messages?.length) return [];
  return negotiation.messages
    .filter((m) => m.direction === "INBOUND")
    .map((m) => {
      const analysis = m.analysis as { category?: unknown } | null | undefined;
      const action = m.proposed_action as { recommended_action?: unknown } | null | undefined;
      return {
        id: m.id,
        from: m.sender || null,
        subject: m.subject || null,
        body: m.content_markdown || "",
        receivedAt: m.created_at,
        category: typeof analysis?.category === "string" ? analysis.category : null,
        recommendedAction: typeof action?.recommended_action === "string" ? action.recommended_action : null,
      };
    })
    .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
}
