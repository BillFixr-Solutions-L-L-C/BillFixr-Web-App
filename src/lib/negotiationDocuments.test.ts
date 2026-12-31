import { describe, expect, it } from "vitest";
import {
  engineEvent,
  engineLetterLabel,
  engineLetters,
  counterTo,
  forCustomer,
  providerBills,
  providerReplies,
} from "./negotiationDocuments";
import type { AutomationMessage, AutomationNegotiation } from "@/types/automation-engine";

function msg(overrides: Partial<AutomationMessage> = {}): AutomationMessage {
  return {
    id: "m1",
    direction: "OUTBOUND",
    sender: "BillFixr Advocate (Auto-Pilot)",
    recipient: "billing@example.org",
    subject: "RE: Account #A-1",
    content_markdown: "Dear Billing,",
    status: "SENT",
    created_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function neg(messages: AutomationMessage[]): Pick<AutomationNegotiation, "messages"> {
  return { messages };
}

describe("engineEvent", () => {
  it("reads the autopilot `event` key and the admin endpoint's `type` key", () => {
    // The engine is inconsistent: every autopilot message carries
    // {event}, and the admin counter-offer endpoint carries {type}.
    // Reading only `event` silently dropped the one letter a human sends.
    expect(engineEvent(msg({ analysis: { event: "DISPUTE_REBUTTAL" } }))).toBe("DISPUTE_REBUTTAL");
    expect(engineEvent(msg({ analysis: { type: "PATIENT_COUNTER_OFFER" } }))).toBe("PATIENT_COUNTER_OFFER");
    expect(engineEvent(msg({ analysis: {} }))).toBe("");
    expect(engineEvent(msg())).toBe("");
  });

  it("ignores a non-string event", () => {
    expect(engineEvent(msg({ analysis: { event: 7 } }))).toBe("");
  });
});

describe("engineLetterLabel", () => {
  it("names each letter the engine sends", () => {
    expect(engineLetterLabel(msg({ analysis: { event: "DISPUTE_REBUTTAL" } }))).toBe("Follow Up Letter");
    expect(engineLetterLabel(msg({ analysis: { event: "PROMISE_CHASE" } }))).toBe("Follow Up Letter");
    expect(engineLetterLabel(msg({ analysis: { event: "FOLLOW_UP_2_SENT" } }))).toBe("Follow Up Letter");
    expect(engineLetterLabel(msg({ analysis: { event: "COUNTER_OFFER_AUTOPILOT" } }))).toBe("Counter-Offer Letter");
    expect(engineLetterLabel(msg({ analysis: { type: "PATIENT_COUNTER_OFFER" } }))).toBe("Counter-Offer Letter");
    expect(engineLetterLabel(msg({ analysis: { event: "SETTLEMENT_ACCEPTED" } }))).toBe("Acknowledgement Sent");
    expect(engineLetterLabel(msg({ analysis: { event: "REVISED_BILL_CORRECTION_REQUESTED" } }))).toBe(
      "Correction Requested",
    );
  });

  it("matches a cadence follow-up of any number", () => {
    for (const n of [1, 2, 3, 11]) {
      expect(engineLetterLabel(msg({ analysis: { event: `FOLLOW_UP_${n}_SENT` } }))).toBe("Follow Up Letter");
    }
    // Shape, not substring: the word alone is not a cadence send.
    expect(engineLetterLabel(msg({ analysis: { event: "FOLLOW_UP_SENT" } }))).toBeNull();
    expect(engineLetterLabel(msg({ analysis: { event: "PRE_FOLLOW_UP_1_SENT" } }))).toBeNull();
  });

  it("refuses a case record that was never posted to the provider", () => {
    // These are entries in the case's own history. Showing them as
    // documents would tell a customer we sent the provider something we
    // did not.
    for (const event of [
      "USER_RESCAN",
      "ADMIN_RERUN",
      "NO_RESPONSE_NOTICE_DRAFTED",
      "CASE_CLOSED_NO_RESPONSE",
      "CASE_CLOSED_PROVIDER_DISPUTED",
    ]) {
      expect(engineLetterLabel(msg({ analysis: { event } }))).toBeNull();
    }
  });

  it("refuses a draft, an inbound reply and a client notice", () => {
    expect(
      engineLetterLabel(msg({ status: "DRAFT", analysis: { event: "DISPUTE_REBUTTAL" } })),
    ).toBeNull();
    expect(
      engineLetterLabel(msg({ direction: "INBOUND", status: "RECEIVED", analysis: { event: "DISPUTE_REBUTTAL" } })),
    ).toBeNull();
    expect(
      engineLetterLabel(msg({ direction: "SYSTEM", analysis: { event: "DISPUTE_REBUTTAL" } })),
    ).toBeNull();
  });
});

describe("engineLetters", () => {
  it("is empty for no negotiation, no messages, or nothing sent", () => {
    expect(engineLetters(null)).toEqual([]);
    expect(engineLetters(undefined)).toEqual([]);
    expect(engineLetters(neg([]))).toEqual([]);
    expect(engineLetters(neg([msg({ analysis: { event: "USER_RESCAN" } })]))).toEqual([]);
  });

  it("returns the letters oldest first, with the slot each one fills", () => {
    const letters = engineLetters(
      neg([
        msg({ id: "b", created_at: "2026-12-05T00:00:00Z", analysis: { event: "SETTLEMENT_ACCEPTED" } }),
        msg({ id: "a", created_at: "2026-12-01T00:00:00Z", analysis: { event: "DISPUTE_REBUTTAL" } }),
        msg({ id: "c", created_at: "2026-12-09T00:00:00Z", analysis: { event: "COUNTER_OFFER_AUTOPILOT" } }),
      ]),
    );
    expect(letters.map((l) => l.id)).toEqual(["a", "b", "c"]);
    expect(letters.map((l) => l.slot)).toEqual(["follow_up_letter", "acknowledgement_sent", null]);
    expect(letters[0].event).toBe("DISPUTE_REBUTTAL");
    expect(letters[0].sentAt).toBe("2026-12-01T00:00:00Z");
  });

  it("carries the subject, and null rather than an empty one", () => {
    const [withSubject, without] = engineLetters(
      neg([
        msg({ id: "a", created_at: "2026-12-01T00:00:00Z", analysis: { event: "DISPUTE_REBUTTAL" } }),
        msg({ id: "b", created_at: "2026-12-02T00:00:00Z", subject: "", analysis: { event: "PROMISE_CHASE" } }),
      ]),
    );
    expect(withSubject.subject).toBe("RE: Account #A-1");
    expect(without.subject).toBeNull();
  });
});

describe("providerReplies", () => {
  function inbound(overrides: Partial<AutomationMessage> = {}): AutomationMessage {
    return msg({
      direction: "INBOUND",
      status: "RECEIVED",
      sender: "billing@example.org",
      recipient: "Jane Patient",
      content_markdown: "We have reviewed the account.",
      ...overrides,
    });
  }

  it("is empty for no negotiation and for a thread with nothing inbound", () => {
    expect(providerReplies(null)).toEqual([]);
    expect(providerReplies(neg([msg({ analysis: { event: "DISPUTE_REBUTTAL" } })]))).toEqual([]);
    // A client notice is SYSTEM and never left the app.
    expect(providerReplies(neg([msg({ direction: "SYSTEM" })]))).toEqual([]);
  });

  it("returns replies newest first", () => {
    const replies = providerReplies(
      neg([
        inbound({ id: "old", created_at: "2026-12-01T00:00:00Z" }),
        inbound({ id: "new", created_at: "2026-12-09T00:00:00Z" }),
        inbound({ id: "mid", created_at: "2026-12-04T00:00:00Z" }),
      ]),
    );
    expect(replies.map((r) => r.id)).toEqual(["new", "mid", "old"]);
  });

  it("carries the body, sender, the engine's reading and its recommendation", () => {
    const [reply] = providerReplies(
      neg([
        inbound({
          analysis: { category: "DISPUTE_REJECTED" },
          proposed_action: { recommended_action: "Escalate with documentation." },
        }),
      ]),
    );
    expect(reply.body).toBe("We have reviewed the account.");
    expect(reply.from).toBe("billing@example.org");
    expect(reply.category).toBe("DISPUTE_REJECTED");
    expect(reply.recommendedAction).toBe("Escalate with documentation.");
  });

  it("leaves the locked revised-bill placeholder as the engine wrote it", () => {
    // The engine substitutes this text deliberately: the corrected bill
    // stays locked until the completion fee is paid. Passing it through
    // means the screen says why there is nothing to read, instead of
    // rendering a blank reply.
    const placeholder = "[Revised bill received. Shown after BillFixr has checked it and the completion fee is paid.]";
    const [reply] = providerReplies(neg([inbound({ content_markdown: placeholder })]));
    expect(reply.body).toBe(placeholder);
  });

  it("reports a missing classification as null rather than guessing one", () => {
    const [reply] = providerReplies(neg([inbound({ analysis: { category: 7 } })]));
    expect(reply.category).toBeNull();
    expect(reply.recommendedAction).toBeNull();
  });
});
// Asked for 2026-12-31: only a new bill goes on the case.
describe("the old bill sent again", () => {
  const repeat = msg({
    id: "in-1",
    direction: "INBOUND",
    created_at: "2026-12-05T00:00:00Z",
    analysis: { category: "ITEMIZED_BILL_PROVIDED", repeat_bill: true },
    attachments: [{ index: 0, filename: "old.jpg", media_type: "image/jpeg", size: 9 }],
    attachments_locked: true,
  });
  const letter = (id: string, event: string, day: string) =>
    msg({ id, direction: "OUTBOUND", status: "SENT", analysis: { event }, created_at: `2026-12-${day}T00:00:00Z` });

  it("is not one of the customer's documents, and is there for staff to check", () => {
    expect(providerBills(neg([repeat]))).toEqual([]);
    expect(providerBills(neg([repeat]), { includeRepeats: true })).toMatchObject([{ messageId: "in-1", repeat: true }]);
  });

  it("stays off the case if it is ever unlocked", () => {
    expect(providerBills(neg([{ ...repeat, attachments_locked: false }]))).toEqual([]);
  });

  it("sends the customer the reply without the files", () => {
    const other = msg({ id: "in-2", direction: "INBOUND", attachments: repeat.attachments });
    const [seen, untouched] = forCustomer({ messages: [repeat, other] } as unknown as AutomationNegotiation).messages;
    expect(seen).toMatchObject({ id: "in-1", attachments: [], attachments_locked: false });
    expect(untouched).toBe(other);
  });

  it("points at the letter that answered it, not an earlier one", () => {
    const messages = [letter("before", "COUNTER_OFFER_AUTOPILOT", "01"), repeat, letter("after", "REPEAT_BILL_COUNTERED", "06")];
    expect(counterTo(neg(messages), repeat)).toMatchObject({ id: "after", label: "Counter Letter" });
    expect(counterTo(neg(messages.slice(0, 2)), repeat)).toBeNull();
  });
});

describe("providerBills", () => {
  function billReply(overrides: Partial<AutomationMessage> = {}): AutomationMessage {
    return msg({
      id: "in-1",
      direction: "INBOUND",
      sender: "billing@example.org",
      status: "RECEIVED",
      content_markdown: "Please find the itemised statement attached.",
      analysis: { category: "ITEMIZED_BILL_PROVIDED" },
      attachments: [{ index: 0, filename: "statement.pdf", media_type: "application/pdf", size: 4096 }],
      ...overrides,
    });
  }

  it("finds the statement a provider attached to a reply", () => {
    // The fault reported on 2026-12-23. The provider sent the
    // line-by-line bill, the screen said so, and the only document row
    // on the case was "New Bill -- Not yet available".
    const [bill] = providerBills(neg([billReply()]));
    expect(bill).toEqual({
      messageId: "in-1",
      index: 0,
      filename: "statement.pdf",
      mediaType: "application/pdf",
      size: 4096,
      receivedAt: "2026-12-01T00:00:00Z",
    });
  });

  it("finds one with no settlement agreed, which is the whole point", () => {
    // This document does NOT depend on a settlement. The corrected bill
    // does, and conflating the two is why a case sitting at
    // ITEMIZED_BILL_RECEIVED with settled_amount null showed the
    // customer nothing at all.
    expect(providerBills(neg([billReply()]))).toHaveLength(1);
  });

  it("keeps every page a billing office sent as its own row", () => {
    const bills = providerBills(
      neg([
        billReply({
          attachments: [
            { index: 0, filename: "page-1.pdf", media_type: "application/pdf", size: 10 },
            { index: 1, filename: "page-2.png", media_type: "image/png", size: 20 },
          ],
        }),
      ]),
    );
    expect(bills.map((b) => b.index)).toEqual([0, 1]);
    expect(bills.map((b) => b.filename)).toEqual(["page-1.pdf", "page-2.png"]);
  });

  it("reads oldest first, the order they arrived in", () => {
    const bills = providerBills(
      neg([
        billReply({ id: "late", created_at: "2026-12-10T00:00:00Z" }),
        billReply({ id: "early", created_at: "2026-12-02T00:00:00Z" }),
      ]),
    );
    expect(bills.map((b) => b.messageId)).toEqual(["early", "late"]);
  });

  it("ignores an attachment on a reply that is not a bill", () => {
    // A HIPAA authorisation form and a charity-care pack are documents
    // the customer can already open from the reply itself. Calling one
    // an itemised bill because it happened to be a PDF would put the
    // wrong name on the wrong file.
    expect(
      providerBills(neg([billReply({ analysis: { category: "HIPAA_AUTH_REQUESTED" } })])),
    ).toEqual([]);
    expect(providerBills(neg([billReply({ analysis: { category: "GENERAL_INQUIRY" } })]))).toEqual([]);
    expect(providerBills(neg([billReply({ analysis: {} })]))).toEqual([]);
    expect(providerBills(neg([billReply({ analysis: undefined })]))).toEqual([]);
  });

  it("ignores our own outbound letters", () => {
    // We attach nothing, but a letter quoting the provider's statement
    // back at them must never be listed as the provider's own document.
    expect(providerBills(neg([billReply({ direction: "OUTBOUND" })]))).toEqual([]);
    expect(providerBills(neg([billReply({ direction: "SYSTEM" })]))).toEqual([]);
  });

  it("returns nothing for a reply that carried no file", () => {
    // "We will send the itemised bill shortly" is classified the same
    // way and is a promise, not a document -- the same distinction that
    // charged a customer $54.99 for a sentence (case ca38e385).
    expect(providerBills(neg([billReply({ attachments: [] })]))).toEqual([]);
    expect(providerBills(neg([billReply({ attachments: undefined })]))).toEqual([]);
  });

  it("holds up with no negotiation and no messages", () => {
    expect(providerBills(null)).toEqual([]);
    expect(providerBills(undefined)).toEqual([]);
    expect(providerBills(neg([]))).toEqual([]);
  });

  it("fetches by the position the engine gave, not by array order", () => {
    // `index` is the attachment's position on its message and is how the
    // bytes are fetched. Renumbering by output order would point the
    // link at a different file on any message where the first attachment
    // was not a bill.
    const [bill] = providerBills(
      neg([billReply({ attachments: [{ index: 3, filename: "s.pdf", media_type: "application/pdf", size: 1 }] })]),
    );
    expect(bill.index).toBe(3);
  });

  it("cannot reach the corrected bill, which is what the fee buys", () => {
    // The one assertion this change rests on. A reply the engine
    // recognised as the CORRECTED bill has its body replaced with a
    // placeholder AND stores no attachment at all -- negotiator.py
    // passes `attachments=None if is_revised_bill`. So the document the
    // completion fee withholds has nothing for this function to find,
    // and the free row it feeds can never serve it.
    //
    // If that engine-side exclusion is ever removed, this reads as a
    // reply with an attachment and the paywall is gone. The engine's own
    // TestTheFeeIsStillTheFee guards the other end.
    const revisedBillReply = billReply({
      content_markdown:
        "[Revised bill received. Shown after BillFixr has checked it and the completion fee is paid.]",
      attachments: [],
    });
    expect(providerBills(neg([revisedBillReply]))).toEqual([]);
  });

  it("reports missing file details as null rather than inventing them", () => {
    const [bill] = providerBills(
      neg([billReply({ attachments: [{ index: 0, filename: null, media_type: null, size: null }] })]),
    );
    expect(bill.filename).toBeNull();
    expect(bill.mediaType).toBeNull();
    expect(bill.size).toBeNull();
  });

  it("marks a bill the engine is withholding, however it was classified", () => {
    const [bill] = providerBills(
      neg([billReply({ attachments_locked: true, analysis: { category: "GENERAL_INQUIRY" } })]),
    );
    expect(bill!.locked).toBe(true);
  });
});
