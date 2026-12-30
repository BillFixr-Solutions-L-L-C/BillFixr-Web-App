import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { syncCaseFromNegotiation } from "@/lib/caseStatusSync";
import {
  getNegotiation,
  syncEngineInbox,
  tickFollowUpCadence,
  tickPromiseChase,
} from "@/lib/automation-engine";
import {
  FORCE_COMPLETE_AFTER_HOURS,
  followUpDecision,
  promiseChaseDecision,
} from "@/lib/followUpCadence";
import { canCloseForNoResponse } from "@/lib/negotiationStatus";
import { isCaseCompleted } from "@/lib/caseStatus";
import { closeCaseForNoResponse } from "@/lib/closeNoResponse";
import { isBackendConfigured } from "@/lib/aiStack";
import { withEngineRetry } from "@/lib/engineRetry";
import { notifyAdmins } from "@/lib/adminNotifications";

// Vercel Cron hits this on a schedule (see vercel.json). Asks the engine
// where each running negotiation stands and advances the case when the
// provider has replied.
//
// The per-case negotiation GET reconciles a case when someone opens it;
// this covers the ones nobody opens, so the "Your provider responded"
// email does not wait on the customer happening to visit.
//
// Daily, not hourly: the Vercel account is on Hobby, which rejects any
// cron expression that would run more than once a day (a deploy with
// `0 */4 * * *` was refused outright). Reconcile-on-read carries the
// common case -- a customer who opens their case sees the truth
// immediately -- so the sweep is the backstop, not the main path.
// The sweep talks to the engine once per case, and a free instance sheds
// requests at random, so every call may need its retries. 300s is both the
// default and the ceiling on Hobby.
export const maxDuration = 300;

// What this handler may spend in total, kept under maxDuration so the
// response below is actually returned rather than the function being cut
// off mid-sweep.
//
// Read per call rather than bound at module load, so a test can shrink it
// without sleeping through four minutes. Binding env at import is a bug
// this codebase has produced five times -- see src/lib/engineRetry.ts.
function budgetMs(): number {
  return Number(process.env.CRON_SWEEP_BUDGET_MS ?? 280_000);
}

// Enough left to be worth starting a case: one read, and one retry of it.
function perCaseMs(): number {
  return Number(process.env.CRON_SWEEP_PER_CASE_MS ?? 40_000);
}

// A provider gets the final gap to answer the LAST chase before the case
// is completed. Without this the second follow-up and the closure would
// land in the same sweep: we would write "we followed up twice" to a
// hospital and close the case minutes later, having given them no time to
// reply to the second letter at all.
function quietLongEnough(
  negotiation: { messages?: { direction?: string; created_at: string }[] | null },
  now: Date = new Date(),
): boolean {
  const outbound = (negotiation.messages ?? []).filter((m) => m?.direction === "OUTBOUND");
  if (outbound.length === 0) return false;
  const latest = outbound.reduce((newest, message) => {
    const at = Date.parse(message.created_at);
    return Number.isFinite(at) && at > newest ? at : newest;
  }, Number.NEGATIVE_INFINITY);
  // An unreadable date is not a reason to end someone's case.
  if (!Number.isFinite(latest)) return false;
  return (now.getTime() - latest) / 3_600_000 >= FORCE_COMPLETE_AFTER_HOURS;
}

// Tells the team at most once a day: this runs several times a day, and the
// same alert on every run is one people learn to ignore.
//
// Only for a mailbox that answered and refused, not for an engine that was
// asleep, which is routine and fixes itself.
async function reportUnreadableInbox(admin: ReturnType<typeof createAdminClient>, reason?: string) {
  const { data: recent } = await admin
    .from("notifications")
    .select("id")
    .eq("type", "inbox_unreadable")
    .gte("created_at", new Date(Date.now() - 24 * 3_600_000).toISOString())
    .limit(1);
  if (recent?.length) return;
  await notifyAdmins(admin, {
    type: "inbox_unreadable",
    domain: "client_data",
    message:
      "Provider replies are not coming in: the advocate mailbox could not be read. " +
      `Nothing providers send will appear on any case until this is fixed, and automatic ` +
      `follow-ups and closing for no reply are paused. Reason: ${reason ?? "unknown"}`,
  });
}

export async function GET(request: Request) {
  const deadline = Date.now() + budgetMs();
  const authHeader = request.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!isBackendConfigured("automation-engine")) {
    // Not an error: before the engine is wired there is nothing to ask.
    return NextResponse.json({ skipped: "automation engine is not configured" });
  }

  const admin = createAdminClient();

  // FIRST, before reading any negotiation: make the engine read its
  // mailbox.
  //
  // Both of the engine's background loops -- the IMAP poller and the
  // autopilot -- are in-process tasks started at startup, and Render's free
  // tier kills them when it spins the service down after ~15 minutes idle.
  // This request is usually what wakes the engine at all, so without an
  // explicit sync the negotiations below are read from before whatever
  // arrived overnight.
  //
  // The ordering is the point, not an optimisation: a reply that landed
  // yesterday has to be seen before this run decides to chase the provider
  // again. Getting this backwards means sending a follow-up to a hospital
  // that already answered.
  //
  // A mailbox we cannot read is not a reason to skip the status sweep,
  // which is this route's original job. It is a reason not to chase or
  // close anything: both say the provider went quiet, and we cannot know.
  let inboxMessages: number | null = null;
  let inboxError = false;
  try {
    const synced = await withEngineRetry(() => syncEngineInbox(), { deadline });
    if (synced?.status === "error") {
      // The mail host refused us. Read as "0 new messages", this hid three
      // days of provider replies (2026-12-26 to 29).
      console.error("The engine could not read its inbox:", synced.error);
      inboxError = true;
      await reportUnreadableInbox(admin, synced.error);
    } else {
      inboxMessages = Number(synced?.new_messages_processed ?? 0);
    }
  } catch (err) {
    console.error("Could not make the engine sync its inbox", err);
    inboxError = true;
  }

  // Only cases the engine is actually running, and only those still short
  // of the response. A case already at response_received or beyond has
  // nothing to learn from this.
  const { data: cases, error } = await admin
    .from("cases")
    .select("id, user_id, status, negotiation_id, savings_found, adjusted_total, last_provider_reply_at")
    .not("negotiation_id", "is", null)
    .in("status", ["uploaded", "scanning", "analyzed", "letter_sent", "awaiting_response"]);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  let advanced = 0;
  let followedUp = 0;
  let heldForReview = 0;
  let completed = 0;
  let deferred = 0;
  // Owed a chase or a closing, and held back because replies are unread.
  let pausedForInbox = 0;
  // Cases where the provider replied, never followed through, and the
  // automatic chases are now spent. Counted separately from `completed`
  // because nothing was closed: a person still has to decide.
  let promisesExhausted = 0;
  const failures: string[] = [];

  for (const caseRow of cases ?? []) {
    // Stop starting cases we cannot finish. Being counted as skipped and
    // picked up by the next run is honest; being cut off mid-case by the
    // platform loses the count and the log line with it.
    if (deadline - Date.now() < perCaseMs()) {
      deferred += 1;
      continue;
    }
    try {
      // Retried, because one shed request used to cost this case a whole
      // day. The engine answered 12 of 14 reads when measured on
      // 2026-11-26 -- fine for a single read, fatal across seven in a row,
      // which is how a sweep that found seven live negotiations advanced
      // none of them. See src/lib/engineRetry.ts.
      const negotiation = await withEngineRetry(
        () => getNegotiation(caseRow.negotiation_id as string),
        { deadline },
      );
      const result = await syncCaseFromNegotiation(admin, caseRow, negotiation);
      if (result.changed) {
        // The provider has replied, so this case is not owed a chase. Moving
        // on also means the decision below never runs against a negotiation
        // we have just learned is answered.
        advanced += 1;
        continue;
      }

      // The follow-up. The engine's tick endpoint does not check the
      // clock -- only its internal autopilot loop does -- so the gap is
      // decided here or not at all. See src/lib/followUpCadence.ts.
      const decision = followUpDecision(negotiation);

      // The provider answered, so no chase for silence is owed -- but one
      // may be owed for what they said and never did.
      //
      // Until this branch existed the sweep stopped here, and that was the
      // whole of the gap: `provider_responded` was treated as the end of
      // our obligations, so a hospital that wrote "this is under review,
      // we will come back to you" and then never did was chased by
      // nothing, by anyone, indefinitely. Same for one that agreed a
      // settlement and never issued the corrected bill -- which also
      // stalls the completion fee, since that is only raised when the
      // revised bill arrives. Asked for on 2026-12-18.
      if (!decision.due && decision.reason === "provider_responded") {
        const promise = promiseChaseDecision(negotiation);
        if (!promise.due) continue;
        if (inboxError) {
          pausedForInbox += 1;
          continue;
        }
        const chased = await withEngineRetry(
          () => tickPromiseChase(caseRow.negotiation_id as string),
          { deadline },
        );
        if (chased?.status === "inbox_unread") {
          pausedForInbox += 1;
        } else if (chased?.status === "success" || chased?.action) {
          followedUp += 1;
        } else if (chased?.status === "needs_review") {
          heldForReview += 1;
          if (chased.recorded) {
            await notifyAdmins(admin, {
              type: "case_stalled",
              domain: "client_data",
              message:
                `A follow-up is due but autopilot is holding case ${caseRow.id.slice(0, 8)} ` +
                `until a finding is reviewed: ${chased.reason ?? "a finding still needs review"}`,
            });
          }
        } else if (chased?.status === "exhausted") {
          // Deliberately NOT closed here. The provider replied, so
          // `closed_no_errors` for non-response would be a false account
          // of events, and CLOSED_NO_RESPONSE is the one ending that is
          // not a "provider responded" status -- writing it would take
          // the admin's "provider disputes the findings" cancel away at
          // exactly the moment it becomes the right call. A person
          // decides; this only makes sure they know.
          promisesExhausted += 1;
          await notifyAdmins(admin, {
            type: "case_stalled",
            domain: "client_data",
            message:
              `Case ${caseRow.id.slice(0, 8)}: the provider replied but never followed ` +
              `through, and the automatic chases are spent. It needs a decision -- ` +
              `close it as disputed, or keep going by hand.`,
          });
        }
        continue;
      }

      // The ending, when the chases are done and nobody answered.
      //
      // Until now this waited on an admin pressing a button, so a case the
      // provider simply ignored -- a normal outcome, not an error -- sat at
      // `awaiting_response` forever while the customer was told we were
      // chasing. Asked for on 2026-12-03: complete it automatically, and
      // leave the admin button in place for finishing one early.
      //
      // Deliberately after the sync above, so a reply that arrived since
      // the last run is seen first and this never closes a case that was
      // in fact answered. canCloseForNoResponse re-checks that anyway.
      if (!decision.due && decision.reason === "follow_ups_exhausted") {
        const check = canCloseForNoResponse(negotiation, caseRow.status, isCaseCompleted);
        if (check.closable && quietLongEnough(negotiation)) {
          if (inboxError) {
            pausedForInbox += 1;
            continue;
          }
          const outcome = await closeCaseForNoResponse(
            admin,
            {
              id: caseRow.id,
              user_id: caseRow.user_id as string,
              status: caseRow.status as string,
              negotiation_id: caseRow.negotiation_id as string,
            },
            `No reply after ${check.followUpsSent} follow-ups.`,
          );
          if (outcome.closed) completed += 1;
        }
        continue;
      }

      if (decision.due) {
        if (inboxError) {
          pausedForInbox += 1;
          continue;
        }
        const ticked = await withEngineRetry(
          () => tickFollowUpCadence(caseRow.negotiation_id as string),
          { deadline },
        );
        // The engine answers `needs_review` when a finding below `high`
        // confidence is holding the case, and sends nothing. That is a
        // correct outcome, not a follow-up, so it is not counted as one.
        if (ticked?.status === "inbox_unread") {
          pausedForInbox += 1;
        } else if (ticked?.status === "success" || ticked?.action) {
          followedUp += 1;
        } else if (ticked?.status === "needs_review") {
          // Counted and, the first time, reported. A hold is a decision
          // someone has to act on, and until now it left no trace at all:
          // `{followedUp: 0, failed: 0}` read as "nothing was due" whether
          // the sweep had chased nobody or been stopped on every case.
          //
          // `recorded` is the engine's own first-time flag, so a case held
          // for weeks does not ring the bell on every run.
          heldForReview += 1;
          if (ticked.recorded) {
            await notifyAdmins(admin, {
              type: "case_stalled",
              domain: "client_data",
              message:
                `A follow-up is due but autopilot is holding case ${caseRow.id.slice(0, 8)} ` +
                `until a finding is reviewed: ${ticked.reason ?? "a finding still needs review"}`,
            });
          }
        }
      }
    } catch (err) {
      // One unreachable negotiation must not stop the rest. The next run
      // retries it, since the case's status is unchanged.
      console.error("Negotiation status sync failed for case", caseRow.id, err);
      failures.push(caseRow.id);
    }
  }

  return NextResponse.json({
    checked: cases?.length ?? 0,
    advanced,
    followedUp,
    heldForReview,
    completed,
    promisesExhausted,
    inboxMessages,
    inboxError,
    failed: failures.length,
    deferred,
    pausedForInbox,
  });
}
