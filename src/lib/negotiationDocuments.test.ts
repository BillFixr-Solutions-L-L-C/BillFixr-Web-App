import { describe, expect, it } from "vitest";
import { engineEvent, engineLetterLabel, engineLetters, providerReplies } from "./negotiationDocuments";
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
