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
  // The answer to a provider who sent the disputed bill back unchanged.
  REPEAT_BILL_COUNTERED: { label: "Counter Letter", slot: null },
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

/** The provider sent the bill we are already disputing, not a new one. */
export function isRepeatBill(message: Pick<AutomationMessage, "analysis">): boolean {
  return (message.analysis as { repeat_bill?: unknown } | null | undefined)?.repeat_bill === true;
}

/**
 * The negotiation as its customer may see it. A repeat of the old bill is
 * not put on the case (2026-12-31), so its files are left out of the
 * response altogether rather than hidden by the screen.
 */
export function forCustomer(negotiation: AutomationNegotiation): AutomationNegotiation {
  if (!negotiation.messages?.some(isRepeatBill)) return negotiation;
  return {
    ...negotiation,
    messages: negotiation.messages.map((m) =>
      isRepeatBill(m) ? { ...m, attachments: [], attachments_locked: false } : m,
    ),
  };
}

const REPEAT_BILL_ANSWERS = new Set([
  "REPEAT_BILL_COUNTERED",
  "COUNTER_OFFER_AUTOPILOT",
  "PATIENT_COUNTER_OFFER",
  "DISPUTE_REBUTTAL",
]);

/** The letter we answered a repeat of the old bill with, once one has gone. */
export function counterTo(
  negotiation: Pick<AutomationNegotiation, "messages"> | null | undefined,
  reply: Pick<AutomationMessage, "created_at">,
): EngineLetter | null {
  const received = Date.parse(reply.created_at);
  return (
    engineLetters(negotiation).find((l) => REPEAT_BILL_ANSWERS.has(l.event) && Date.parse(l.sentAt) >= received) ?? null
  );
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
/** The engine's own verdict that a reply carried the itemised bill. */
export const ITEMISED_BILL_CATEGORY = "ITEMIZED_BILL_PROVIDED";

export type ProviderBill = {
  /** The reply it arrived on, which with `index` is how it is fetched. */
  messageId: string;
  index: number;
  filename: string | null;
  mediaType: string | null;
  size: number | null;
  receivedAt: string;
  /** Withheld by the engine until someone has priced it and the fee is
   *  paid. Absent means free. */
  locked?: boolean;
  /** The old bill sent again. Staff only. */
  repeat?: boolean;
};

/**
 * The itemised bills a provider has actually sent, oldest first.
 *
 * This is NOT the corrected bill, and the distinction is the whole
 * reason this function exists rather than the revised-bill gate being
 * widened to cover it.
 *
 *   - The CORRECTED bill is what a provider reissues after agreeing to
 *     reduce the account. It carries the reduction, the completion fee
 *     is a share of that reduction, and so it is withheld until the fee
 *     is paid. It only exists at SETTLEMENT_AGREED, and the engine
 *     deliberately stores no attachment on a message it has recognised
 *     as that bill -- so nothing this function returns is ever the
 *     document the fee buys.
 *   - An ITEMISED bill is the line-by-line statement our dispute letter
 *     demands by name. A provider can send one at any point, it reflects
 *     no agreement and saves the customer nothing, and charging for it
 *     would be charging for a document we asked for on the customer's
 *     behalf. It is free.
 *
 * Conflating the two is what the reports of 2026-12-21 and 2026-12-23
 * both come down to. A case sat at ITEMIZED_BILL_RECEIVED with
 * `settled_amount` null, the provider having sent the statement, and the
 * screen said "New Bill -- Not yet available", which was true of the
 * corrected bill and useless to someone holding a statement the provider
 * had plainly sent. Making the New Bill row fire on that document
 * instead would have run it through `receive_revised_bill`, which
 * computes the fee as a share of (balance - settled); with no settlement
 * agreed `settled` is 0, so the "saving" is the entire bill and the fee
 * a fifth of it. The bill is shown on its own row, for nothing, and the
 * New Bill row keeps meaning the corrected bill.
 *
 * One exception, since 2026-12-29: a bill the engine could not price may
 * well BE the corrected bill, so the engine withholds it and it comes
 * back here `locked`. It is not free until a person has said it saves
 * nothing.
 *
 * The old bill sent back is left out: it is not a new document. Staff ask
 * for it with `includeRepeats`, to check that is what it is.
 *
 * Judged by the engine's classification, not by the file: an attachment
 * on a HIPAA authorisation request or a charity-care pack is a document
 * the customer can already open from the reply itself, and it is not a
 * bill.
 */
export function providerBills(
  negotiation: Pick<AutomationNegotiation, "messages"> | null | undefined,
  { includeRepeats = false }: { includeRepeats?: boolean } = {},
): ProviderBill[] {
  if (!negotiation?.messages?.length) return [];
  const bills: ProviderBill[] = [];
  for (const message of negotiation.messages) {
    if (message.direction !== "INBOUND") continue;
    const analysis = message.analysis as { category?: unknown } | null | undefined;
    const locked = message.attachments_locked === true;
    const repeat = isRepeatBill(message);
    if (repeat && !includeRepeats) continue;
    if (!locked && !repeat && analysis?.category !== ITEMISED_BILL_CATEGORY) continue;
    for (const attachment of message.attachments ?? []) {
      bills.push({
        messageId: message.id,
        index: attachment.index,
        filename: attachment.filename ?? null,
        mediaType: attachment.media_type ?? null,
        size: attachment.size ?? null,
        receivedAt: message.created_at,
        ...(locked ? { locked } : {}),
        ...(repeat ? { repeat } : {}),
      });
    }
  }
  return bills.sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
}
