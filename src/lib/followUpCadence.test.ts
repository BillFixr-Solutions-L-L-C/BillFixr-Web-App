import { describe, expect, it } from "vitest";

import {
  FOLLOW_UP_GAP_HOURS,
  MAX_FOLLOW_UPS,
  MAX_PROMISE_CHASES,
  followUpDecision,
  gapHoursAfter,
  promiseChaseDecision,
} from "@/lib/followUpCadence";
import type { AutomationMessage, AutomationNegotiation } from "@/types/automation-engine";

const NOW = new Date("2026-11-10T12:00:00Z");

function hoursAgo(hours: number): string {
  return new Date(NOW.getTime() - hours * 3_600_000).toISOString();
}

function outbound(createdAt: string): AutomationMessage {
  return {
    id: `m-${createdAt}`,
    direction: "OUTBOUND",
    sender: "advocate@billfixr.com",
    recipient: "billing@hospital.test",
    subject: "Formal Billing Dispute",
    content_markdown: "...",
    status: "SENT",
    created_at: createdAt,
  };
}

function inbound(createdAt: string): AutomationMessage {
  return { ...outbound(createdAt), id: `in-${createdAt}`, direction: "INBOUND" };
}

function negotiation(
  overrides: Partial<Pick<AutomationNegotiation, "status" | "cadence_step" | "messages">> = {},
) {
  return {
    status: "DISPUTE_SENT" as AutomationNegotiation["status"],
    cadence_step: 0,
    messages: [outbound(hoursAgo(80))],
    ...overrides,
  };
}

describe("followUpDecision", () => {
  it("is due once the gap has elapsed", () => {
    expect(followUpDecision(negotiation(), NOW)).toEqual({ due: true, nextStep: 1 });
  });

  it("counts the next step from the follow-ups already sent", () => {
    // The default fixture's message is 80 hours old, which clears the first
    // gap but not the second -- so this one supplies its own.
    expect(
      followUpDecision(negotiation({ cadence_step: 1, messages: [outbound(hoursAgo(100))] }), NOW),
    ).toEqual({ due: true, nextStep: 2 });
  });

  it("is not due before the gap has elapsed", () => {
    // The engine's tick endpoint does not check the clock, so without this
    // a daily cron would send a follow-up every day instead of every three.
    const decision = followUpDecision(
      negotiation({ messages: [outbound(hoursAgo(71))] }),
      NOW,
    );
    expect(decision).toEqual({ due: false, reason: "too_soon", hoursSinceLastSend: 71 });
  });

  it("is due exactly on the boundary", () => {
    expect(followUpDecision(negotiation({ messages: [outbound(hoursAgo(FOLLOW_UP_GAP_HOURS[0]))] }), NOW))
      .toEqual({ due: true, nextStep: 1 });
  });

  it("never chases a provider that has replied", () => {
    // The worst failure mode this machinery has.
    expect(
      followUpDecision(
        negotiation({ status: "COUNTER_OFFER_RECEIVED" as AutomationNegotiation["status"] }),
        NOW,
      ),
    ).toEqual({ due: false, reason: "provider_responded" });
  });

  it("stops once the schedule is exhausted", () => {
    expect(followUpDecision(negotiation({ cadence_step: MAX_FOLLOW_UPS }), NOW)).toEqual({
      due: false,
      reason: "follow_ups_exhausted",
    });
  });

  it("treats a missing cadence_step as none sent", () => {
    const rest = { status: negotiation().status, messages: negotiation().messages };
    expect(followUpDecision(rest as ReturnType<typeof negotiation>, NOW)).toEqual({
      due: true,
      nextStep: 1,
    });
  });

  it("does not follow up when nothing has been sent", () => {
    // A tick here would send "follow-up #1" to a provider that never
    // received the dispute letter.
    expect(followUpDecision(negotiation({ messages: [] }), NOW)).toEqual({
      due: false,
      reason: "nothing_sent_yet",
    });
  });

  it("ignores inbound messages when measuring the gap", () => {
    // An inbound message is not something we sent, so it must not reset the
    // clock — nor start it.
    expect(followUpDecision(negotiation({ messages: [inbound(hoursAgo(1))] }), NOW)).toEqual({
      due: false,
      reason: "nothing_sent_yet",
    });
  });

  it("measures from the newest outbound message, whatever order they arrive in", () => {
    // The list comes off the wire and its order is not part of the
    // contract, so the newest cannot be assumed to be last.
    const messages = [outbound(hoursAgo(10)), outbound(hoursAgo(200)), outbound(hoursAgo(90))];
    expect(followUpDecision(negotiation({ messages }), NOW)).toEqual({
      due: false,
      reason: "too_soon",
      hoursSinceLastSend: 10,
    });
  });

  it("resets the clock on anything we send, not just follow-ups", () => {
    // A counter-offer we sent yesterday means the provider has had one day,
    // not three — exactly as the engine's own loop treats it.
    const messages = [outbound(hoursAgo(100)), outbound(hoursAgo(24))];
    expect(followUpDecision(negotiation({ cadence_step: 1, messages }), NOW)).toMatchObject({
      due: false,
      reason: "too_soon",
    });
  });

  it("does not send off an unparseable date", () => {
    const messages = [{ ...outbound(hoursAgo(90)), created_at: "not a date" }];
    expect(followUpDecision(negotiation({ messages }), NOW)).toEqual({
      due: false,
      reason: "nothing_sent_yet",
    });
  });

  it("survives a null message in the list", () => {
    const messages = [null as unknown as AutomationMessage, outbound(hoursAgo(90))];
    expect(followUpDecision(negotiation({ messages }), NOW)).toEqual({ due: true, nextStep: 1 });
  });
});

// --- the schedule itself ---------------------------------------------
//
// 72 hours and then four days, two chases, asked for on 2026-12-03. It
// used to be 72 hours repeated three times.

describe("the chase schedule", () => {
  it("waits 72 hours before the first chase and four days before the second", () => {
    expect(FOLLOW_UP_GAP_HOURS).toEqual([72, 96]);
    expect(gapHoursAfter(0)).toBe(72);
    expect(gapHoursAfter(1)).toBe(96);
  });

  it("is two chases, not three", () => {
    expect(MAX_FOLLOW_UPS).toBe(2);
  });

  it("does not chase again three days after the first chase", () => {
    // The regression a single gap would reintroduce: at 72 hours past the
    // FIRST follow-up the second is not yet owed, because its gap is four
    // days.
    expect(
      followUpDecision(negotiation({ cadence_step: 1, messages: [outbound(hoursAgo(72))] }), NOW),
    ).toEqual({ due: false, reason: "too_soon", hoursSinceLastSend: 72 });
  });

  it("chases a second time once the four days are up", () => {
    expect(
      followUpDecision(negotiation({ cadence_step: 1, messages: [outbound(hoursAgo(96))] }), NOW),
    ).toEqual({ due: true, nextStep: 2 });
  });
});

describe("promiseChaseDecision", () => {
  // A reply is not an answer. followUpDecision stops at
  // `provider_responded`, which is right for the letter it drives and
  // wrong as a permanent exemption: before this existed, a hospital that
  // wrote "under review, we will come back to you" and then never did was
  // chased by nothing at all. Asked for on 2026-12-18.
  function replied(
    overrides: Partial<
      Pick<AutomationNegotiation, "status" | "messages" | "promise_chase_step">
    > = {},
  ) {
    return {
      status: "IN_REVIEW" as AutomationNegotiation["status"],
      promise_chase_step: 0,
      messages: [inbound(hoursAgo(24 * 9))],
      ...overrides,
    };
  }

  it("leaves a fresh reply alone", () => {
    const decision = promiseChaseDecision(replied({ messages: [inbound(hoursAgo(24 * 2))] }), NOW);
    expect(decision).toEqual({ due: false, reason: "too_soon", kind: "reply", daysWaited: 2 });
  });

  it("chases a reply that went nowhere for a week", () => {
    expect(promiseChaseDecision(replied(), NOW)).toEqual({
      due: true,
      kind: "reply",
      nextStep: 1,
      daysWaited: 9,
    });
  });

  it("gives a reissued statement longer than an email", () => {
    // The same thread, nine days quiet: late for an answer, not yet late
    // for a billing office to cut a corrected statement.
    const messages = [inbound(hoursAgo(24 * 9))];
    expect(promiseChaseDecision(replied({ messages }), NOW).due).toBe(true);
    expect(
      promiseChaseDecision(replied({ status: "SETTLEMENT_AGREED", messages }), NOW).due,
    ).toBe(false);
    expect(
      promiseChaseDecision(
        replied({ status: "SETTLEMENT_AGREED", messages: [inbound(hoursAgo(24 * 15))] }),
        NOW,
      ),
    ).toEqual({ due: true, kind: "revised_bill", nextStep: 1, daysWaited: 15 });
  });

  it("restarts their clock when we are the ones who wrote last", () => {
    // Their reply was three weeks ago; we countered yesterday. Nobody is
    // late for answering a letter they got this morning.
    const decision = promiseChaseDecision(
      replied({
        status: "COUNTER_OFFER_SENT",
        messages: [inbound(hoursAgo(24 * 21)), outbound(hoursAgo(24))],
      }),
      NOW,
    );
    expect(decision.due).toBe(false);
    expect(decision).toMatchObject({ reason: "too_soon", daysWaited: 1 });
  });

  it("asks for nothing while the ball is in our court", () => {
    for (const status of [
      "COUNTER_OFFER_RECEIVED",
      "ITEMIZED_BILL_RECEIVED",
      // Added 2026-12-23. The provider has asked for written
      // authorisation from the patient, so this is the most literal case
      // of the three -- and the chase body asks them for a corrected
      // statement, the supporting documentation, or a written decision,
      // every one of which they may withhold until that authorisation is
      // on file. Chasing here reads as a system that did not read the
      // reply it is answering.
      "HIPAA_AUTH_PENDING",
    ] as const) {
      expect(promiseChaseDecision(replied({ status }), NOW)).toEqual({
        due: false,
        reason: "nothing_outstanding",
      });
    }
  });

  it("still treats an authorisation request as a reply, just not a chaseable one", () => {
    // The distinction that makes the line above safe to keep. The
    // provider HAS written back, so the "we have not heard from you"
    // cadence must stay stopped -- it is only the promise chase that
    // finds nothing outstanding. Conflating the two would hand this
    // status back to the letter that accuses them of silence.
    const neg = negotiation({ status: "HIPAA_AUTH_PENDING", messages: [inbound(hoursAgo(24 * 30))] });
    expect(followUpDecision(neg, NOW)).toMatchObject({ due: false, reason: "provider_responded" });
    expect(promiseChaseDecision(replied({ status: "HIPAA_AUTH_PENDING" }), NOW)).toMatchObject({
      due: false,
      reason: "nothing_outstanding",
    });
  });

  it("asks for nothing on a case that is already over", () => {
    for (const status of ["COMPLETED", "CLOSED_PROVIDER_DISPUTED", "AWAITING_COMPLETION_FEE"] as const) {
      expect(promiseChaseDecision(replied({ status }), NOW).due).toBe(false);
    }
  });

  it("stops after the chases are spent", () => {
    expect(
      promiseChaseDecision(replied({ promise_chase_step: MAX_PROMISE_CHASES }), NOW),
    ).toEqual({ due: false, reason: "chases_exhausted", kind: "reply" });
  });

  it("sends nothing off a date it could not read", () => {
    const decision = promiseChaseDecision(
      replied({ messages: [{ ...inbound(hoursAgo(24 * 9)), created_at: "whenever" }] }),
      NOW,
    );
    expect(decision).toEqual({ due: false, reason: "no_activity", kind: "reply" });
  });

  it("treats a thread with no messages as nothing to chase", () => {
    expect(promiseChaseDecision(replied({ messages: [] }), NOW)).toEqual({
      due: false,
      reason: "no_activity",
      kind: "reply",
    });
  });

  it("counts a missing step as none sent", () => {
    const decision = promiseChaseDecision(
      { status: "IN_REVIEW", messages: [inbound(hoursAgo(24 * 9))] } as Parameters<
        typeof promiseChaseDecision
      >[0],
      NOW,
    );
    expect(decision).toMatchObject({ due: true, nextStep: 1 });
  });
});
