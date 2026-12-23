import { beforeEach, describe, expect, it, vi } from "vitest";

import { syncCaseFromNegotiation } from "@/lib/caseStatusSync";
import type { AutomationNegotiationStatus } from "@/types/automation-engine";

const sendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email", () => ({ sendEmail }));

const notifyAdmins = vi.hoisted(() => vi.fn());
vi.mock("@/lib/adminNotifications", () => ({ notifyAdmins }));

const notifyCustomer = vi.hoisted(() => vi.fn());
vi.mock("@/lib/customerNotifications", () => ({ notifyCustomer }));

type UpdateOutcome = { data: { id: string }[] | null; error: { message: string } | null };

// Minimal stand-in for the two calls the sync makes: a conditional update
// on cases, then a profiles lookup for the email address.
function adminClient(outcome: UpdateOutcome, profile: { name: string | null; email: string } | null) {
  const update = vi.fn();
  const client = {
    from(table: string) {
      if (table === "cases") {
        return {
          update(values: Record<string, unknown>) {
            update(values);
            const chain = {
              eq: () => chain,
              select: async () => outcome,
            };
            return chain;
          },
        };
      }
      return {
        select: () => ({ eq: () => ({ single: async () => ({ data: profile }) }) }),
      };
    },
  };
  return { client: client as never, update };
}

// The sync also reconciles the money columns now, so it needs the
// settlement fields. `settled_amount: null` is the normal case -- nothing
// has been agreed -- and src/lib/settlementFigures.test.ts covers what
// happens when something has.
function neg(status: AutomationNegotiationStatus | string, settled: number | null = null) {
  return { status, total_billed: 1000, original_balance_due: 400, settled_amount: settled } as never;
}

const CASE = { id: "case-1", user_id: "user-1", status: "awaiting_response" };
const PROFILE = { name: "Jane", email: "jane@example.com" };

describe("syncCaseFromNegotiation", () => {
  beforeEach(() => {
    sendEmail.mockReset();
    sendEmail.mockResolvedValue(undefined);
    notifyAdmins.mockReset();
    notifyAdmins.mockResolvedValue({ sent: 1 });
    notifyCustomer.mockReset();
    notifyCustomer.mockResolvedValue({ sent: 1 });
  });

  it("advances the case and emails once when the provider has replied", async () => {
    const { client, update } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);

    const result = await syncCaseFromNegotiation(client, CASE, neg("REPLY_RECEIVED"));

    expect(result).toEqual({ changed: true, from: "awaiting_response", to: "response_received", emailed: true });
    expect(update).toHaveBeenCalledWith({ status: "response_received" });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "jane@example.com" }));
  });

  it("does nothing while the provider has not replied", async () => {
    const { client, update } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);

    const result = await syncCaseFromNegotiation(client, CASE, neg("DISPATCHED"));

    expect(result).toEqual({ changed: false, reason: "no_response_yet" });
    expect(update).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("never rewrites a case that is already past the response", async () => {
    // The failure this prevents: the engine settling a case and this
    // dragging it back to "the provider replied", losing paid/resolved.
    const { client, update } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);

    for (const status of ["response_received", "payment_pending", "resolved", "paid", "closed"]) {
      const result = await syncCaseFromNegotiation(client, { ...CASE, status }, neg("COMPLETED"));
      expect(result).toEqual({ changed: false, reason: "status_not_advanceable" });
    }
    expect(update).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends no second email when a concurrent poll already advanced the case", async () => {
    // The update is conditional on the status we read, so the loser of the
    // race matches no row — which is what keeps this to one email.
    const { client } = adminClient({ data: [], error: null }, PROFILE);

    const result = await syncCaseFromNegotiation(client, CASE, neg("REPLY_RECEIVED"));

    expect(result).toEqual({ changed: false, reason: "status_not_advanceable" });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("still reports the advance when the email fails", async () => {
    const { client } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);
    sendEmail.mockRejectedValue(new Error("resend down"));

    const result = await syncCaseFromNegotiation(client, CASE, neg("HOSPITAL_ACCEPTED"));

    expect(result).toEqual({ changed: true, from: "awaiting_response", to: "response_received", emailed: false });
  });

  it("throws when the status write fails, so the caller can retry", async () => {
    const { client } = adminClient({ data: null, error: { message: "deadlock" } }, PROFILE);

    await expect(syncCaseFromNegotiation(client, CASE, neg("REPLY_RECEIVED"))).rejects.toThrow("deadlock");
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("advances from every pre-response status", async () => {
    for (const status of ["uploaded", "scanning", "analyzed", "letter_sent", "awaiting_response"]) {
      const { client } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);
      const result = await syncCaseFromNegotiation(client, { ...CASE, status }, neg("REPLY_RECEIVED"));
      expect(result).toMatchObject({ changed: true, from: status });
    }
  });

  it("advances on every engine status that means the provider wrote back", async () => {
    const responded: AutomationNegotiationStatus[] = [
      "REPLY_RECEIVED",
      "COUNTER_OFFER_SENT",
      "COUNTER_OFFER_RECEIVED",
      "DISPUTE_ESCALATION",
      "PROVIDER_NO_ERROR",
      "FINANCIAL_ASSISTANCE_REQUIRED",
      "ITEMIZED_BILL_RECEIVED",
      "HOSPITAL_ACCEPTED",
      "HELD_FOR_REVIEW",
      "SETTLEMENT_AGREED",
      "AWAITING_COMPLETION_FEE",
      "COMPLETED",
      // Moved up from the waiting list on 2026-11-25. Both are set in
      // exactly one place in the engine -- the handler that processes an
      // INBOUND provider email -- so neither can happen unless the
      // provider wrote back. IN_REVIEW is that handler's fallback for a
      // reply it could not categorise; HIPAA_AUTH_PENDING is the provider
      // asking the customer for written authorisation.
      //
      // Having them below cost three customers their notification: their
      // cases sat at letter_sent with replies already read and filed, the
      // oldest for nine days, and no email was ever sent.
      "IN_REVIEW",
      "HIPAA_AUTH_PENDING",
    ];
    for (const status of responded) {
      const { client } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);
      const result = await syncCaseFromNegotiation(client, CASE, neg(status));
      expect(result, status).toMatchObject({ changed: true });
    }
  });

  it("stays put on every engine status that means nothing came back", async () => {
    // Only these two now. They are the statuses the engine sets without
    // any inbound mail at all: DISPATCHED when the letter goes out, and
    // CLOSED_NO_RESPONSE on an explicit closure for silence.
    const waiting: AutomationNegotiationStatus[] = ["DISPATCHED", "CLOSED_NO_RESPONSE"];
    for (const status of waiting) {
      const { client } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);
      const result = await syncCaseFromNegotiation(client, CASE, neg(status));
      expect(result, status).toEqual({ changed: false, reason: "no_response_yet" });
    }
  });
});

// Nothing told the team a provider had replied, and above all nothing
// told them a settlement was parked waiting for a person. A case in that
// state cannot finish until somebody opens it.
describe("telling the team", () => {
  beforeEach(() => {
    sendEmail.mockReset();
    sendEmail.mockResolvedValue(undefined);
    notifyAdmins.mockReset();
    notifyAdmins.mockResolvedValue({ sent: 2 });
  });

  it("notifies the negotiation team when a provider replies", async () => {
    const { client } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);

    await syncCaseFromNegotiation(client, CASE, neg("REPLY_RECEIVED"));

    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notifyAdmins).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "provider_replied", domain: "negotiation" }),
    );
  });

  it("says so when the settlement is parked for review", async () => {
    const { client } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);

    await syncCaseFromNegotiation(client, CASE, neg("HELD_FOR_REVIEW"));

    expect(notifyAdmins).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "settlement_held" }),
    );
    expect(notifyAdmins.mock.calls[0][1].message).toMatch(/needs review/i);
  });

  it("stays silent while nothing has come back", async () => {
    const { client } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);

    await syncCaseFromNegotiation(client, CASE, neg("DISPATCHED"));

    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it("tells them once, not on every poll", async () => {
    // The conditional update is what guarantees it: the poll that loses
    // the race matches no row and returns before this point.
    const { client } = adminClient({ data: [], error: null }, PROFILE);

    const result = await syncCaseFromNegotiation(client, CASE, neg("REPLY_RECEIVED"));

    expect(result).toEqual({ changed: false, reason: "status_not_advanceable" });
    expect(notifyAdmins).not.toHaveBeenCalled();
  });
});

describe("telling the customer", () => {
  beforeEach(() => {
    notifyCustomer.mockReset();
    notifyCustomer.mockResolvedValue({ sent: 1 });
  });

  // Email is a message; the bell is a record. Someone who opens the
  // dashboard next week with the mail archived still needs to see that
  // the provider answered.
  it("tells the customer their provider replied", async () => {
    const { client } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);

    await syncCaseFromNegotiation(client, CASE, neg("REPLY_RECEIVED"));

    expect(notifyCustomer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "user-1", type: "provider_replied" }),
    );
  });

  // The conditional update is what makes this once-per-case: a second
  // poll matches no row, so nothing below it runs.
  it("does not tell them again on a poll that changed nothing", async () => {
    const { client } = adminClient({ data: [], error: null }, PROFILE);

    await syncCaseFromNegotiation(client, CASE, neg("REPLY_RECEIVED"));

    expect(notifyCustomer).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "provider_replied" }),
    );
  });

  it("says nothing at all while the provider has not replied", async () => {
    const { client } = adminClient({ data: [{ id: "case-1" }], error: null }, PROFILE);

    await syncCaseFromNegotiation(client, CASE, neg("DISPATCHED"));

    expect(notifyCustomer).not.toHaveBeenCalled();
  });
});

// Reported 2026-12-21: "Notification is not coming in for every response
// coming from the provider, Notification only came once, for the first
// response from provider."
//
// The announcement used to live inside the once-per-case status
// transition, so a provider's second and third replies said nothing.
describe("a notification for every provider reply", () => {
  // The sync now makes two different updates to `cases`: the claim on
  // last_provider_reply_at, and the status advance. This records them
  // separately so a test can say which one it means, and lets the claim
  // be failed on its own to simulate a lost race.
  function replyClient({ claimWins = true, statusAdvances = true } = {}) {
    const updates: Record<string, unknown>[] = [];
    const client = {
      from(table: string) {
        if (table === "cases") {
          return {
            update(values: Record<string, unknown>) {
              updates.push(values);
              const claiming = "last_provider_reply_at" in values;
              const won = claiming ? claimWins : statusAdvances;
              const chain = {
                eq: () => chain,
                is: () => chain,
                select: async () => ({ data: won ? [{ id: "case-1" }] : [], error: null }),
              };
              return chain;
            },
          };
        }
        return {
          select: () => ({ eq: () => ({ single: async () => ({ data: PROFILE }) }) }),
        };
      },
    };
    return { client: client as never, updates };
  }

  function reply(id: string, receivedAt: string, subject = "RE: dispute") {
    return {
      id,
      direction: "INBOUND",
      sender: "billing@hospital.example",
      subject,
      content_markdown: "We are reviewing the account.",
      created_at: receivedAt,
      analysis: null,
      proposed_action: null,
    };
  }

  function negWithReplies(messages: unknown[], status = "REPLY_RECEIVED") {
    return { ...(neg(status) as object), messages } as never;
  }

  beforeEach(() => {
    sendEmail.mockReset();
    sendEmail.mockResolvedValue(undefined);
    notifyAdmins.mockReset();
    notifyAdmins.mockResolvedValue({ sent: 1 });
    notifyCustomer.mockReset();
    notifyCustomer.mockResolvedValue({ sent: 1 });
  });

  it("announces a second reply on a case that already reached response_received", async () => {
    // The exact reported case: the status cannot advance again, so the
    // old code returned before reaching any notification.
    const { client } = replyClient({ statusAdvances: false });

    await syncCaseFromNegotiation(
      client,
      { id: "case-1", user_id: "user-1", status: "response_received", last_provider_reply_at: "2026-12-20T10:00:00Z" },
      negWithReplies([reply("m2", "2026-12-21T10:00:00Z")]),
    );

    expect(notifyCustomer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "user-1", type: "provider_replied" }),
    );
  });

  it("says nothing, and writes nothing, when a later poll sees the same reply again", async () => {
    // Both halves matter. Re-announcing would spam the customer; writing
    // the same high-water mark back on every poll would mean a database
    // write per case per poll for no news. The cron sweeps every case, so
    // that is the difference between a quiet run and a pointless one.
    const { client, updates } = replyClient({ statusAdvances: false });

    await syncCaseFromNegotiation(
      client,
      { id: "case-1", user_id: "user-1", status: "response_received", last_provider_reply_at: "2026-12-21T10:00:00Z" },
      negWithReplies([reply("m2", "2026-12-21T10:00:00Z")]),
    );

    expect(notifyCustomer).not.toHaveBeenCalled();
    expect(notifyAdmins).not.toHaveBeenCalled();
    expect(updates).not.toContainEqual(expect.objectContaining({ last_provider_reply_at: expect.anything() }));
  });

  it("announces each of two replies that arrived between polls", async () => {
    const { client } = replyClient({ statusAdvances: false });

    await syncCaseFromNegotiation(
      client,
      { id: "case-1", user_id: "user-1", status: "response_received", last_provider_reply_at: "2026-12-20T10:00:00Z" },
      negWithReplies([reply("m2", "2026-12-21T09:00:00Z"), reply("m3", "2026-12-21T11:00:00Z")]),
    );

    expect(notifyCustomer).toHaveBeenCalledTimes(2);
  });

  it("records the newest reply as the high-water mark", async () => {
    const { client, updates } = replyClient({ statusAdvances: false });

    await syncCaseFromNegotiation(
      client,
      { id: "case-1", user_id: "user-1", status: "response_received", last_provider_reply_at: "2026-12-20T10:00:00Z" },
      negWithReplies([reply("m2", "2026-12-21T09:00:00Z"), reply("m3", "2026-12-21T11:00:00Z")]),
    );

    expect(updates).toContainEqual({ last_provider_reply_at: "2026-12-21T11:00:00Z" });
  });

  it("stays silent when another poll claimed the same reply first", async () => {
    // Two polls read the same old mark; only one may announce.
    const { client } = replyClient({ claimWins: false, statusAdvances: false });

    await syncCaseFromNegotiation(
      client,
      { id: "case-1", user_id: "user-1", status: "response_received", last_provider_reply_at: "2026-12-20T10:00:00Z" },
      negWithReplies([reply("m2", "2026-12-21T10:00:00Z")]),
    );

    expect(notifyCustomer).not.toHaveBeenCalled();
  });

  it("still announces once when the negotiation carries no messages at all", async () => {
    // The floor: a caller handing over a summary with no messages must
    // not silently stop notifying. This is the pre-existing behaviour.
    const { client } = replyClient();

    await syncCaseFromNegotiation(
      client,
      { id: "case-1", user_id: "user-1", status: "awaiting_response" },
      neg("REPLY_RECEIVED"),
    );

    expect(notifyCustomer).toHaveBeenCalledTimes(1);
  });

  it("does not announce twice when the reply was already announced by name", async () => {
    // Belt and braces: the floor must not fire on top of the per-reply
    // path, or the first reply would notify twice.
    const { client } = replyClient();

    await syncCaseFromNegotiation(
      client,
      { id: "case-1", user_id: "user-1", status: "awaiting_response", last_provider_reply_at: null },
      negWithReplies([reply("m1", "2026-12-21T10:00:00Z")]),
    );

    expect(notifyCustomer).toHaveBeenCalledTimes(1);
  });
});

describe("an email for every provider reply, not only the first", () => {
  // Reported 2026-12-23: "the notifications is not coming in to the
  // client every time a new message comes in from the provider".
  //
  // The in-app notice was already per-reply (fixed 2026-12-21). The
  // EMAIL was not: it sat inside the status transition, which is
  // deliberately once per case, so the second reply from a billing
  // office produced a dashboard notice and no mail at all. Someone who
  // is not sitting on the dashboard had no way to know.
  function replyClient({ claimWins = true, statusAdvances = true } = {}) {
    const client = {
      from(table: string) {
        if (table === "cases") {
          return {
            update(values: Record<string, unknown>) {
              const claiming = "last_provider_reply_at" in values;
              const won = claiming ? claimWins : statusAdvances;
              const chain = {
                eq: () => chain,
                is: () => chain,
                select: async () => ({ data: won ? [{ id: "case-1" }] : [], error: null }),
              };
              return chain;
            },
          };
        }
        return {
          select: () => ({ eq: () => ({ single: async () => ({ data: PROFILE }) }) }),
        };
      },
    };
    return client as never;
  }

  function reply(id: string, receivedAt: string) {
    return {
      id,
      direction: "INBOUND",
      sender: "billing@hospital.example",
      subject: "RE: dispute",
      content_markdown: "We are reviewing the account.",
      created_at: receivedAt,
      analysis: null,
      proposed_action: null,
    };
  }

  function negWithReplies(messages: unknown[], status = "REPLY_RECEIVED") {
    return { ...(neg(status) as object), messages } as never;
  }

  beforeEach(() => {
    sendEmail.mockReset();
    sendEmail.mockResolvedValue(undefined);
    notifyAdmins.mockReset();
    notifyAdmins.mockResolvedValue({ sent: 1 });
    notifyCustomer.mockReset();
    notifyCustomer.mockResolvedValue({ sent: 1 });
  });

  it("emails on a second reply, after the status can no longer advance", async () => {
    // The reported case exactly.
    await syncCaseFromNegotiation(
      replyClient({ statusAdvances: false }),
      { id: "case-1", user_id: "user-1", status: "response_received", last_provider_reply_at: "2026-12-20T10:00:00Z" },
      negWithReplies([reply("m2", "2026-12-21T10:00:00Z")]),
    );

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "jane@example.com" }));
  });

  it("emails on a reply to a case that has settled and moved well past the response", async () => {
    // A reply can land on a negotiation whose status says something else
    // entirely. announceNewReplies sits above that gate for the notice;
    // the mail has to sit there with it.
    await syncCaseFromNegotiation(
      replyClient({ statusAdvances: false }),
      { id: "case-1", user_id: "user-1", status: "paid", last_provider_reply_at: "2026-12-20T10:00:00Z" },
      negWithReplies([reply("m9", "2026-12-21T10:00:00Z")], "SETTLEMENT_AGREED"),
    );

    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("sends one email for two replies that arrived between polls", async () => {
    // The notices are the record -- one for each thing they said -- and
    // the mail is the nudge to go and read them. Two notices, one trip.
    await syncCaseFromNegotiation(
      replyClient({ statusAdvances: false }),
      { id: "case-1", user_id: "user-1", status: "response_received", last_provider_reply_at: "2026-12-20T10:00:00Z" },
      negWithReplies([reply("m2", "2026-12-21T09:00:00Z"), reply("m3", "2026-12-21T11:00:00Z")]),
    );

    expect(notifyCustomer).toHaveBeenCalledTimes(2);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("sends no email when a later poll sees the same reply again", async () => {
    await syncCaseFromNegotiation(
      replyClient({ statusAdvances: false }),
      { id: "case-1", user_id: "user-1", status: "response_received", last_provider_reply_at: "2026-12-21T10:00:00Z" },
      negWithReplies([reply("m2", "2026-12-21T10:00:00Z")]),
    );

    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends no email when another poll claimed the same reply first", async () => {
    await syncCaseFromNegotiation(
      replyClient({ claimWins: false, statusAdvances: false }),
      { id: "case-1", user_id: "user-1", status: "response_received", last_provider_reply_at: "2026-12-20T10:00:00Z" },
      negWithReplies([reply("m2", "2026-12-21T10:00:00Z")]),
    );

    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends exactly one email when the first reply also advances the status", async () => {
    // The per-reply path and the transition floor both run on this one.
    // Only one of them may write to the customer.
    const result = await syncCaseFromNegotiation(
      replyClient(),
      { id: "case-1", user_id: "user-1", status: "awaiting_response", last_provider_reply_at: null },
      negWithReplies([reply("m1", "2026-12-21T10:00:00Z")]),
    );

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ changed: true, from: "awaiting_response", to: "response_received", emailed: true });
  });

  it("still emails once on a transition carrying no messages at all", async () => {
    // The floor. A caller handing over a summary with no messages must
    // not silently stop emailing -- no mail would be a worse regression
    // than the one being fixed.
    const result = await syncCaseFromNegotiation(
      replyClient(),
      { id: "case-1", user_id: "user-1", status: "awaiting_response" },
      neg("REPLY_RECEIVED"),
    );

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ changed: true, from: "awaiting_response", to: "response_received", emailed: true });
  });

  it("records the reply and the notice even when the mail provider is down", async () => {
    // The reply has already arrived and is already written down. A
    // failing Resend must not take the notice with it.
    sendEmail.mockRejectedValue(new Error("resend down"));

    await syncCaseFromNegotiation(
      replyClient({ statusAdvances: false }),
      { id: "case-1", user_id: "user-1", status: "response_received", last_provider_reply_at: "2026-12-20T10:00:00Z" },
      negWithReplies([reply("m2", "2026-12-21T10:00:00Z")]),
    );

    expect(notifyCustomer).toHaveBeenCalledTimes(1);
  });

  it("reports emailed false on a transition whose mail failed", async () => {
    sendEmail.mockRejectedValue(new Error("resend down"));

    const result = await syncCaseFromNegotiation(
      replyClient(),
      { id: "case-1", user_id: "user-1", status: "awaiting_response", last_provider_reply_at: null },
      negWithReplies([reply("m1", "2026-12-21T10:00:00Z")]),
    );

    expect(result).toEqual({ changed: true, from: "awaiting_response", to: "response_received", emailed: false });
  });
});
