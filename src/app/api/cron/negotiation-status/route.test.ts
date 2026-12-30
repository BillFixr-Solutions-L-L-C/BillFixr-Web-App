import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";
import { AutomationEngineError } from "@/lib/automation-engine";

const adminMock = createSupabaseMock();
const getNegotiation = vi.fn();
const syncEngineInbox = vi.fn();
const tickFollowUpCadence = vi.fn();
const tickPromiseChase = vi.fn();
const syncCaseFromNegotiation = vi.fn();
const isBackendConfigured = vi.fn();
const notifyAdmins = vi.fn();
const closeCaseForNoResponse = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn(() => adminMock.client) }));
vi.mock("@/lib/aiStack", () => ({ isBackendConfigured: (...a: unknown[]) => isBackendConfigured(...a) }));
vi.mock("@/lib/closeNoResponse", () => ({
  closeCaseForNoResponse: (...a: unknown[]) => closeCaseForNoResponse(...a),
}));
vi.mock("@/lib/adminNotifications", () => ({
  notifyAdmins: (...a: unknown[]) => notifyAdmins(...a),
}));
vi.mock("@/lib/caseStatusSync", () => ({
  syncCaseFromNegotiation: (...a: unknown[]) => syncCaseFromNegotiation(...a),
}));
vi.mock("@/lib/automation-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automation-engine")>()),
  getNegotiation: (...a: unknown[]) => getNegotiation(...a),
  syncEngineInbox: (...a: unknown[]) => syncEngineInbox(...a),
  tickFollowUpCadence: (...a: unknown[]) => tickFollowUpCadence(...a),
  tickPromiseChase: (...a: unknown[]) => tickPromiseChase(...a),
}));

const { GET } = await import("./route");

const SECRET = "test-cron-secret";

function request(auth = `Bearer ${SECRET}`) {
  return new Request("http://localhost/api/cron/negotiation-status", {
    headers: auth ? { authorization: auth } : {},
  });
}

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}

/** A negotiation that is owed its next follow-up. */
function overdue(overrides: Record<string, unknown> = {}) {
  return {
    id: "neg-1",
    status: "DISPUTE_SENT",
    cadence_step: 0,
    messages: [
      {
        id: "m1",
        direction: "OUTBOUND",
        created_at: hoursAgo(80),
        sender: "a",
        recipient: "b",
        subject: "s",
        content_markdown: "c",
        status: "SENT",
      },
    ],
    ...overrides,
  };
}

function oneRunningCase() {
  adminMock.queueResult("cases", {
    data: [{ id: "case-1", user_id: "user-1", status: "awaiting_response", negotiation_id: "neg-1" }],
    error: null,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  adminMock.reset();
  process.env.CRON_SECRET = SECRET;
  isBackendConfigured.mockReturnValue(true);
  syncEngineInbox.mockResolvedValue({ status: "success", new_messages_processed: 0 });
  syncCaseFromNegotiation.mockResolvedValue({ changed: false, reason: "no_response_yet" });
  tickFollowUpCadence.mockResolvedValue({ status: "success", action: "followup_1_sent" });
  tickPromiseChase.mockResolvedValue({ status: "success", action: "promise_chase_1_sent" });
  // Retries without the real backoff, which would exceed vitest's timeout.
  vi.stubEnv("AUTOMATION_ENGINE_RETRY_DELAY_MS", "0");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A request the free instance shed: 503 with an empty body. */
const shed = () => new AutomationEngineError("negotiation lookup failed", 503, "");

describe("riding out the engine shedding requests", () => {
  // The regression. On 2026-11-26 this sweep found seven live
  // negotiations and advanced none of them: the free instance sheds about
  // one request in seven, each hanging ~28s before a 503, and there was
  // no second attempt. Three cases whose provider had already replied sat
  // at letter_sent for over a week with the customer told nothing.
  it("advances a case whose first read was shed", async () => {
    getNegotiation.mockRejectedValueOnce(shed()).mockResolvedValue(overdue({ status: "IN_REVIEW" }));
    syncCaseFromNegotiation.mockResolvedValue({ changed: true, from: "letter_sent", to: "response_received" });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(getNegotiation).toHaveBeenCalledTimes(2);
    expect(syncCaseFromNegotiation).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({ checked: 1, advanced: 1, failed: 0 });
  });

  it("records the case as failed when every attempt is shed", async () => {
    getNegotiation.mockRejectedValue(shed());
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(getNegotiation).toHaveBeenCalledTimes(3);
    expect(syncCaseFromNegotiation).not.toHaveBeenCalled();
    expect(body).toMatchObject({ checked: 1, advanced: 0, failed: 1 });
  });

  it("does not retry a negotiation id the engine does not hold", async () => {
    getNegotiation.mockRejectedValue(new AutomationEngineError("not found", 404, ""));
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(getNegotiation).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({ failed: 1 });
  });

  it("retries a shed mailbox read instead of reporting the inbox unreadable", async () => {
    syncEngineInbox.mockRejectedValueOnce(shed()).mockResolvedValue({ status: "success", new_messages_processed: 2 });
    getNegotiation.mockResolvedValue(overdue());
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(body).toMatchObject({ inboxError: false, inboxMessages: 2 });
  });

  // One slow case must not get the sweep cut off mid-flight by the
  // platform, losing the count and the log line with it.
  it("defers the cases it cannot finish inside the budget", async () => {
    vi.stubEnv("CRON_SWEEP_BUDGET_MS", "0");
    adminMock.queueResult("cases", {
      data: [
        { id: "case-1", user_id: "user-1", status: "awaiting_response", negotiation_id: "neg-1" },
        { id: "case-2", user_id: "user-2", status: "awaiting_response", negotiation_id: "neg-2" },
      ],
      error: null,
    });

    const body = await (await GET(request())).json();

    expect(getNegotiation).not.toHaveBeenCalled();
    expect(body).toMatchObject({ checked: 2, deferred: 2, failed: 0 });
  });
});

describe("GET /api/cron/negotiation-status", () => {
  it("rejects a request without the cron secret", async () => {
    const res = await GET(request(""));
    expect(res.status).toBe(401);
    expect(syncEngineInbox).not.toHaveBeenCalled();
    expect(tickFollowUpCadence).not.toHaveBeenCalled();
  });

  it("skips quietly when the engine is not configured", async () => {
    isBackendConfigured.mockReturnValue(false);
    const body = await (await GET(request())).json();
    expect(body.skipped).toBeTruthy();
    expect(syncEngineInbox).not.toHaveBeenCalled();
  });

  it("reads the mailbox BEFORE reading any negotiation", async () => {
    // The ordering is the point. A reply that arrived overnight has to be
    // seen before this run decides to chase the provider again — otherwise
    // we send a follow-up to a hospital that already answered. The engine's
    // own poller dies when the free tier spins the service down, and this
    // request is usually what wakes it at all.
    const order: string[] = [];
    syncEngineInbox.mockImplementation(async () => {
      order.push("sync-inbox");
      return { status: "success", new_messages_processed: 1 };
    });
    getNegotiation.mockImplementation(async () => {
      order.push("get-negotiation");
      return overdue();
    });
    oneRunningCase();

    await GET(request());

    expect(order).toEqual(["sync-inbox", "get-negotiation"]);
  });

  it("sends the follow-up that is due", async () => {
    getNegotiation.mockResolvedValue(overdue());
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(tickFollowUpCadence).toHaveBeenCalledWith("neg-1");
    expect(body.followedUp).toBe(1);
    expect(body.checked).toBe(1);
  });

  it("does not send a follow-up before the 72-hour gap", async () => {
    // Without the gap check this daily cron would chase the provider every
    // single day: the engine's tick endpoint does not check the clock.
    getNegotiation.mockResolvedValue(overdue({ messages: [
      { id: "m1", direction: "OUTBOUND", created_at: hoursAgo(10), sender: "a", recipient: "b", subject: "s", content_markdown: "c", status: "SENT" },
    ] }));
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(tickFollowUpCadence).not.toHaveBeenCalled();
    expect(body.followedUp).toBe(0);
  });

  it("does not follow up a case it has just advanced to response_received", async () => {
    // The provider replied, so this case is not owed a chase.
    getNegotiation.mockResolvedValue(overdue());
    syncCaseFromNegotiation.mockResolvedValue({
      changed: true,
      from: "awaiting_response",
      to: "response_received",
      emailed: true,
    });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(body.advanced).toBe(1);
    expect(body.followedUp).toBe(0);
    expect(tickFollowUpCadence).not.toHaveBeenCalled();
  });

  it("stops after the third follow-up", async () => {
    getNegotiation.mockResolvedValue(overdue({ cadence_step: 3 }));
    oneRunningCase();

    await GET(request());

    expect(tickFollowUpCadence).not.toHaveBeenCalled();
  });

  it("does not count a review hold as a follow-up sent", async () => {
    // The engine answers `needs_review` and sends nothing when a finding
    // below `high` confidence is holding the case. That is a correct
    // outcome, not a chase.
    getNegotiation.mockResolvedValue(overdue());
    tickFollowUpCadence.mockResolvedValue({ status: "needs_review", message: "Autopilot paused" });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(tickFollowUpCadence).toHaveBeenCalledTimes(1);
    expect(body.followedUp).toBe(0);
  });

  it("counts a review hold and names the finding to an admin", async () => {
    // What this is for: a held case left no trace anywhere. The sweep
    // answered {followedUp: 0, failed: 0}, which reads the same whether
    // nothing was due or autopilot was stopped on every case. Three live
    // negotiations sat like that for 18 days (2026-12-01).
    getNegotiation.mockResolvedValue(overdue());
    tickFollowUpCadence.mockResolvedValue({
      status: "needs_review",
      reason: "Possible FQHC Sliding Fee Review",
      recorded: true,
    });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(body.heldForReview).toBe(1);
    expect(body.followedUp).toBe(0);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notifyAdmins.mock.calls[0][1]).toMatchObject({
      type: "case_stalled",
      message: expect.stringContaining("Possible FQHC Sliding Fee Review"),
    });
  });

  it("does not ring the bell again for a hold already reported", async () => {
    // This route runs every 30 minutes and the engine's own loop every 60
    // seconds. Only the call that recorded the hold may notify.
    getNegotiation.mockResolvedValue(overdue());
    tickFollowUpCadence.mockResolvedValue({
      status: "needs_review",
      reason: "Possible FQHC Sliding Fee Review",
      recorded: false,
    });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(body.heldForReview).toBe(1);
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it("completes a case by itself once the chases are done and nobody replied", async () => {
    // Until 2026-12-03 this waited on an admin pressing a button, so a
    // provider who simply ignored us -- a normal outcome, not an error --
    // left the case at `awaiting_response` forever while the customer was
    // still being told we were chasing.
    getNegotiation.mockResolvedValue({
      ...overdue(),
      status: "DISPATCHED",
      cadence_step: 2,
      messages: [{ direction: "OUTBOUND", created_at: hoursAgo(100) }],
    });
    closeCaseForNoResponse.mockResolvedValue({ closed: true, emailed: true, negotiation: {} });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(closeCaseForNoResponse).toHaveBeenCalledTimes(1);
    expect(body.completed).toBe(1);
    expect(tickFollowUpCadence).not.toHaveBeenCalled();
  });

  it("gives the provider the final gap to answer the last chase", async () => {
    // Without this the second follow-up and the closure land in the same
    // sweep: we write "we followed up" to a hospital and close the case
    // minutes later, having given them no time to reply to that letter.
    getNegotiation.mockResolvedValue({
      ...overdue(),
      status: "DISPATCHED",
      cadence_step: 2,
      messages: [{ direction: "OUTBOUND", created_at: hoursAgo(10) }],
    });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(closeCaseForNoResponse).not.toHaveBeenCalled();
    expect(body.completed).toBe(0);
  });

  it("never completes a case whose provider has replied", async () => {
    getNegotiation.mockResolvedValue({
      ...overdue(),
      status: "COUNTER_OFFER_RECEIVED",
      cadence_step: 2,
      messages: [{ direction: "OUTBOUND", created_at: hoursAgo(500) }],
    });
    syncCaseFromNegotiation.mockResolvedValue({ changed: false });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(closeCaseForNoResponse).not.toHaveBeenCalled();
    expect(body.completed).toBe(0);
  });

  it("counts a sent follow-up as sent, not as held", async () => {
    getNegotiation.mockResolvedValue(overdue());
    tickFollowUpCadence.mockResolvedValue({ status: "success", action: "followup_1_sent" });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(body.followedUp).toBe(1);
    expect(body.heldForReview).toBe(0);
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it("still sweeps the cases when the mailbox cannot be read", async () => {
    // A mailbox we cannot reach is not a reason to skip this route's
    // original job.
    syncEngineInbox.mockRejectedValue(new Error("IMAP timeout"));
    getNegotiation.mockResolvedValue(overdue());
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(body.inboxError).toBe(true);
    expect(body.inboxMessages).toBeNull();
    expect(body.checked).toBe(1);
    expect(syncCaseFromNegotiation).toHaveBeenCalledTimes(1);
  });

  describe("says nothing about a provider's silence while replies are unread", () => {
    beforeEach(() => {
      syncEngineInbox.mockResolvedValue({ status: "error", error: "LOGIN failed", new_messages_processed: 0 });
      adminMock.queueResult("notifications", { data: [{ id: "n-1" }], error: null });
    });

    it("does not send a follow-up that is due", async () => {
      getNegotiation.mockResolvedValue(overdue());
      oneRunningCase();

      const body = await (await GET(request())).json();

      expect(tickFollowUpCadence).not.toHaveBeenCalled();
      expect(body).toMatchObject({ followedUp: 0, failed: 0, pausedForInbox: 1 });
    });

    it("does not chase a promise that is due", async () => {
      getNegotiation.mockResolvedValue(
        overdue({
          status: "IN_REVIEW",
          messages: [{ direction: "INBOUND", created_at: hoursAgo(24 * 20) }],
        }),
      );
      oneRunningCase();

      const body = await (await GET(request())).json();

      expect(tickPromiseChase).not.toHaveBeenCalled();
      expect(body.pausedForInbox).toBe(1);
    });

    it("does not close a case for no reply", async () => {
      getNegotiation.mockResolvedValue(
        overdue({
          status: "DISPATCHED",
          cadence_step: 2,
          messages: [{ direction: "OUTBOUND", created_at: hoursAgo(100) }],
        }),
      );
      oneRunningCase();

      const body = await (await GET(request())).json();

      expect(closeCaseForNoResponse).not.toHaveBeenCalled();
      expect(body).toMatchObject({ completed: 0, pausedForInbox: 1 });
    });
  });

  it("counts a chase the engine itself held back as paused, not sent", async () => {
    tickFollowUpCadence.mockResolvedValue({ status: "inbox_unread" });
    getNegotiation.mockResolvedValue(overdue());
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(body).toMatchObject({ followedUp: 0, pausedForInbox: 1 });
  });

  describe("when the engine answers that the mailbox refused it", () => {
    // A 200 whose body says "error". Read as an empty inbox, it hid every
    // provider reply from 2026-12-26 to 29 behind a green run.
    const refused = {
      status: "error",
      error: "error: LOGIN Authentication failed. Viewing emails has been disabled",
      new_messages_processed: 0,
    };

    it("says so, and tells the team why", async () => {
      syncEngineInbox.mockResolvedValue(refused);
      adminMock.queueResult("notifications", { data: [], error: null });
      adminMock.queueResult("cases", { data: [], error: null });

      const body = await (await GET(request())).json();

      expect(body).toMatchObject({ inboxError: true, inboxMessages: null });
      expect(notifyAdmins).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          type: "inbox_unreadable",
          message: expect.stringContaining("Viewing emails has been disabled"),
        }),
      );
    });

    it("does not repeat the alert within a day", async () => {
      syncEngineInbox.mockResolvedValue(refused);
      adminMock.queueResult("notifications", { data: [{ id: "n-1" }], error: null });
      adminMock.queueResult("cases", { data: [], error: null });

      const body = await (await GET(request())).json();

      expect(body.inboxError).toBe(true);
      expect(notifyAdmins).not.toHaveBeenCalled();
    });
  });

  it("reports how many new messages the mailbox had", async () => {
    syncEngineInbox.mockResolvedValue({ status: "success", new_messages_processed: 3 });
    adminMock.queueResult("cases", { data: [], error: null });

    const body = await (await GET(request())).json();

    expect(body.inboxMessages).toBe(3);
    expect(body.inboxError).toBe(false);
  });

  it("one unreachable negotiation does not stop the rest", async () => {
    adminMock.queueResult("cases", {
      data: [
        { id: "case-1", user_id: "u", status: "awaiting_response", negotiation_id: "neg-1" },
        { id: "case-2", user_id: "u", status: "awaiting_response", negotiation_id: "neg-2" },
      ],
      error: null,
    });
    getNegotiation.mockRejectedValueOnce(new Error("engine down")).mockResolvedValue(overdue());

    const body = await (await GET(request())).json();

    expect(body.failed).toBe(1);
    expect(body.followedUp).toBe(1);
  });

  it("a failed tick is reported, not swallowed", async () => {
    getNegotiation.mockResolvedValue(overdue());
    tickFollowUpCadence.mockRejectedValue(new Error("engine refused"));
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(body.failed).toBe(1);
    expect(body.followedUp).toBe(0);
  });

  it("returns 500 when the cases query fails", async () => {
    adminMock.queueResult("cases", { data: null, error: { message: "db down" } });
    expect((await GET(request())).status).toBe(500);
  });
});

describe("chasing a provider who replied and then went quiet", () => {
  // The gap this closes. followUpDecision returns `provider_responded`
  // and the sweep used to stop there, treating any reply as the end of
  // our obligations -- so a hospital that said "this is under review, we
  // will come back to you" and then never did was chased by nobody, and
  // one that agreed a settlement and never issued the corrected bill
  // stalled the completion fee with it. Asked for on 2026-12-18.

  /** Replied nine days ago and has done nothing since. */
  function wentQuiet(overrides: Record<string, unknown> = {}) {
    return overdue({
      status: "IN_REVIEW",
      promise_chase_step: 0,
      messages: [
        {
          id: "in1",
          direction: "INBOUND",
          created_at: hoursAgo(24 * 9),
          sender: "billing@hospital.test",
          recipient: "advocate@billfixr.com",
          subject: "Re: dispute",
          content_markdown: "This is under review, we will come back to you.",
          status: "RECEIVED",
        },
      ],
      ...overrides,
    });
  }

  it("chases the promise instead of stopping at the reply", async () => {
    getNegotiation.mockResolvedValue(wentQuiet());
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(tickPromiseChase).toHaveBeenCalledWith("neg-1");
    expect(tickFollowUpCadence).not.toHaveBeenCalled();
    expect(body).toMatchObject({ checked: 1, followedUp: 1, failed: 0 });
  });

  it("never sends the 'we have not heard from you' letter to someone who wrote", async () => {
    getNegotiation.mockResolvedValue(wentQuiet({ status: "COUNTER_OFFER_SENT" }));
    oneRunningCase();

    await GET(request());

    expect(tickFollowUpCadence).not.toHaveBeenCalled();
    expect(tickPromiseChase).toHaveBeenCalledTimes(1);
  });

  it("leaves a provider who replied this week alone", async () => {
    getNegotiation.mockResolvedValue(
      wentQuiet({
        messages: [{ ...wentQuiet().messages[0], created_at: hoursAgo(24 * 2) }],
      }),
    );
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(tickPromiseChase).not.toHaveBeenCalled();
    expect(body).toMatchObject({ followedUp: 0 });
  });

  it("asks a provider that agreed a settlement for the corrected bill", async () => {
    getNegotiation.mockResolvedValue(
      wentQuiet({
        status: "SETTLEMENT_AGREED",
        messages: [{ ...wentQuiet().messages[0], created_at: hoursAgo(24 * 15) }],
      }),
    );
    oneRunningCase();

    await GET(request());

    expect(tickPromiseChase).toHaveBeenCalledWith("neg-1");
  });

  it("tells an admin when the chases are spent, and closes nothing", async () => {
    // The case must survive this moment at a provider-responded status:
    // that is what the manual "provider disputes the findings" cancel
    // requires, and it is exactly the point at which it becomes the right
    // call.
    getNegotiation.mockResolvedValue(wentQuiet({ promise_chase_step: 1 }));
    tickPromiseChase.mockResolvedValue({ status: "exhausted", chases_sent: 2 });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(closeCaseForNoResponse).not.toHaveBeenCalled();
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notifyAdmins.mock.calls[0][1].message).toContain("needs a decision");
    expect(body).toMatchObject({ promisesExhausted: 1, completed: 0 });
  });

  it("reports a hold without counting it as a chase", async () => {
    getNegotiation.mockResolvedValue(wentQuiet());
    tickPromiseChase.mockResolvedValue({
      status: "needs_review",
      reason: "a low-confidence finding",
      recorded: true,
    });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(body).toMatchObject({ followedUp: 0, heldForReview: 1 });
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });

  it("does not chase a case whose reply arrived on this very run", async () => {
    // The sync runs first and reports a change, so the chase decision is
    // never reached on a negotiation we have just learned is answered.
    getNegotiation.mockResolvedValue(wentQuiet());
    syncCaseFromNegotiation.mockResolvedValue({ changed: true, from: "letter_sent", to: "response_received" });
    oneRunningCase();

    const body = await (await GET(request())).json();

    expect(tickPromiseChase).not.toHaveBeenCalled();
    expect(body).toMatchObject({ advanced: 1 });
  });
});
