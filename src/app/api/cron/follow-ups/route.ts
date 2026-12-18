import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendEmail } from "@/lib/email";
import { escapeHtml } from "@/lib/html";
import { emailCopy, fillCopy, type EmailMessage } from "@/lib/emailCopy";
import { customerLanguage, type Language } from "@/lib/language";
import {
  type ReengagementStage,
  mayNudge,
  recordNudge,
  reengagementSecret,
  stageDue,
  unsubscribeUrl,
} from "@/lib/reengagement";

// Vercel Cron hits this on a schedule (see vercel.json). Sends the
// 3/7/21-day follow-up emails for cases stuck in awaiting_response.
// Content is a fixed template — no AI involved, per BACKEND-PLAN.md.
export async function GET(request: Request) {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const supabase = createAdminClient();

  const { data: dueFollowUps, error } = await supabase
    .from("follow_ups")
    .select("id, cadence_day, cases(id, status, bills(filename), profiles!cases_user_id_fkey(name, email, communication_language))")
    .eq("sent", false)
    .lte("scheduled_at", new Date().toISOString());

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  type DueFollowUp = {
    id: string;
    cases: {
      status?: string | null;
      bills: { filename: string } | null;
      profiles: { name: string; email: string; communication_language: string | null } | null;
    } | null;
  };

  // Only send "still waiting on your provider" nudges for cases that are
  // actually still awaiting a response. A case that already received a reply,
  // settled, or closed should retire its stale follow-up rows silently.
  const WAITING_STATUSES = new Set(["letter_sent", "awaiting_response"]);

  let sentCount = 0;
  for (const followUp of (dueFollowUps ?? []) as unknown as DueFollowUp[]) {
    const caseRow = followUp.cases;
    if (caseRow?.status && !WAITING_STATUSES.has(caseRow.status)) {
      await supabase.from("follow_ups").update({ sent: true }).eq("id", followUp.id);
      continue;
    }
    const profile = caseRow?.profiles;
    const filename = caseRow?.bills?.filename ?? "your bill";

    if (!profile?.email) continue;

    try {
      // Their language, from the profile. This email says "no action is
      // needed", which is only reassuring if they can read it.
      const language = customerLanguage(profile);
      const copy = emailCopy("stillWaiting", language);
      await sendEmail({
        to: profile.email,
        subject: copy.subject,
        html: followUpEmailHtml({ name: profile.name, filename, copy, language }),
      });
      await supabase.from("follow_ups").update({ sent: true }).eq("id", followUp.id);
      sentCount += 1;
    } catch (err) {
      // leave sent=false so the next cron run retries it
      console.error("Follow-up send failed for", followUp.id, err);
    }
  }

  // Two more jobs ride on this cron rather than getting their own.
  // Vercel's Hobby plan allows two cron entries in total and both are
  // already spoken for (see vercel.json), so a third schedule is not
  // available to us. This one already exists to send customer email once
  // a day, which is exactly the cadence both of these want.
  const nudges = await sendReengagementNudges(supabase);
  const trimmed = await trimSignupAttempts(supabase);

  return NextResponse.json({
    processed: dueFollowUps?.length ?? 0,
    sent: sentCount,
    nudges,
    signupAttemptsTrimmed: trimmed,
  });
}

// Old rows from the registration rate limiter. Nothing reads an attempt
// older than a day, and the table would otherwise grow forever off the
// back of exactly the bot traffic it exists to measure.
async function trimSignupAttempts(supabase: ReturnType<typeof createAdminClient>): Promise<number> {
  const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const { error, count } = await supabase
    .from("signup_attempts")
    .delete({ count: "exact" })
    .lt("created_at", cutoff);
  if (error) {
    console.error("Could not trim signup_attempts:", error.message);
    return 0;
  }
  return count ?? 0;
}

/**
 * The re-engagement nudge: people who registered and never uploaded a
 * bill, at about a month and again at about three.
 *
 * Asked for 2026-12-18. The guard that matters is `mayNudge`, and
 * specifically that it requires a CONFIRMED address: on the day this was
 * written 593 of 600 accounts had never created a case, but 555 of those
 * had never confirmed an address or signed in even once. Mailing the
 * larger number would have been a bulk send from billfixr.com to
 * addresses nobody has proved exist -- and that is the domain the hospital
 * appeal letters go out on. The honest list was 37 people.
 */
async function sendReengagementNudges(
  supabase: ReturnType<typeof createAdminClient>,
): Promise<{ sent: number; skipped: number; failed: number }> {
  const result = { sent: 0, skipped: 0, failed: 0 };
  const secret = reengagementSecret();
  if (!secret) {
    console.error("No secret available to sign unsubscribe links; skipping re-engagement.");
    return result;
  }

  // The oldest stage boundary. Nobody younger than this can be due
  // anything, so they are not worth reading.
  const earliest = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const { data: candidates, error } = await supabase
    .from("profiles")
    .select("id, email, name, created_at, communication_language, reengagement_opted_out")
    .eq("reengagement_opted_out", false)
    .lte("created_at", earliest)
    .limit(500);

  if (error) {
    console.error("Could not read re-engagement candidates:", error.message);
    return result;
  }
  if (!candidates?.length) return result;

  const ids = candidates.map((c) => c.id as string);
  // Anyone who ever started anything is a customer, not a lapsed
  // registration -- bills as well as cases, because an upload that never
  // became a case still means they tried.
  const [{ data: cases }, { data: bills }, { data: sends }] = await Promise.all([
    supabase.from("cases").select("user_id").in("user_id", ids),
    supabase.from("bills").select("user_id").in("user_id", ids),
    supabase.from("reengagement_sends").select("user_id, stage").in("user_id", ids),
  ]);
  const everUsed = new Set([...(cases ?? []), ...(bills ?? [])].map((r) => r.user_id as string));
  const sentAlready = new Map<string, ReengagementStage[]>();
  for (const row of sends ?? []) {
    const list = sentAlready.get(row.user_id as string) ?? [];
    list.push(row.stage as ReengagementStage);
    sentAlready.set(row.user_id as string, list);
  }

  // Confirmation state lives in auth.users, not profiles, so it has to be
  // asked for separately. Without it this would mail the bots.
  const confirmed = new Set<string>();
  for (const id of ids) {
    const { data } = await supabase.auth.admin.getUserById(id);
    if (data?.user?.email_confirmed_at) confirmed.add(id);
  }

  for (const candidate of candidates) {
    const id = candidate.id as string;
    const email = candidate.email as string | null;
    if (!email) continue;

    if (!mayNudge({
      emailConfirmed: confirmed.has(id),
      hasEverUsed: everUsed.has(id),
      optedOut: Boolean(candidate.reengagement_opted_out),
    })) {
      result.skipped += 1;
      continue;
    }

    const stage = stageDue(candidate.created_at as string, sentAlready.get(id) ?? []);
    if (!stage) {
      result.skipped += 1;
      continue;
    }

    // Claimed BEFORE sending, so two overlapping runs cannot both mail the
    // same person: the unique constraint lets exactly one of them through.
    // The record is removed again if the send fails, so a transient Resend
    // error does not cost someone their nudge permanently.
    if (!(await recordNudge(supabase, id, stage))) {
      result.skipped += 1;
      continue;
    }

    try {
      const language = customerLanguage(candidate as { communication_language: string | null });
      const copy = emailCopy(stage === "month_1" ? "nudgeMonth1" : "nudgeMonth3", language);
      await sendEmail({
        to: email,
        subject: copy.subject,
        html: nudgeEmailHtml({
          name: (candidate.name as string | null) ?? "",
          copy,
          language,
          unsubscribe: unsubscribeUrl(id, secret, "https://www.billfixr.com"),
        }),
      });
      result.sent += 1;
    } catch (err) {
      console.error("Re-engagement send failed for", id, err);
      await supabase.from("reengagement_sends").delete().eq("user_id", id).eq("stage", stage);
      result.failed += 1;
    }
  }

  return result;
}

function followUpEmailHtml({
  name,
  filename,
  copy,
  language,
}: {
  name: string;
  filename: string;
  copy: EmailMessage;
  language: Language;
}) {
  // "Hi <name>," in their language. The name is interpolated and the
  // punctuation differs, so it is not part of the body copy.
  const who = (name ?? "").trim();
  const greeting = language === "es" ? (who ? `Hola ${who},` : "Hola,") : who ? `Hi ${who},` : "Hi there,";
  return `<!DOCTYPE html>
<html lang="${language}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(copy.subject)}</title>
</head>
<body style="margin:0; padding:0; background-color:#f4fffa; font-family:Arial, Helvetica, sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4fffa; padding:40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px; width:100%; background-color:#ffffff; border-radius:24px; box-shadow:0 4px 24px rgba(0,0,0,0.06); overflow:hidden;">
          <tr>
            <td align="center" style="padding:40px 40px 24px;">
              <table role="presentation" cellpadding="0" cellspacing="0">
                <tr>
                  <td valign="middle" style="padding-right:8px;">
                    <img src="https://www.billfixr.com/logo-icon-green.png" width="28" height="28" alt="BillFixr" style="display:block;" />
                  </td>
                  <td valign="middle">
                    <span style="font-size:20px; font-weight:700; color:#0f7545;">Bill</span><span style="font-size:20px; font-weight:700; color:#eaa93f;">Fixr</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:0 40px 8px;">
              <h1 style="margin:0; font-size:22px; line-height:1.3; color:#003322; font-weight:700; text-align:center;">
                ${escapeHtml(copy.heading)}
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 40px 0;">
              <p style="margin:0; font-size:14px; line-height:1.6; color:#4d6276; text-align:center;">
                ${escapeHtml(greeting)} ${escapeHtml(fillCopy(copy.body, { filename }))}
              </p>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:32px 40px 40px;">
              <table role="presentation" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="border-radius:999px; background-color:#0f7545;">
                    <a href="https://billfixr.com/dashboard/case"
                       style="display:inline-block; padding:14px 40px; font-size:14px; font-weight:700; color:#ffffff; text-decoration:none; border-radius:999px;">
                      ${escapeHtml(copy.cta)}
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// The nudge's own template. Shares nothing with followUpEmailHtml above
// on purpose: that one is transactional and has no unsubscribe, and the
// footer below is a legal requirement for this one rather than a
// decoration. Keeping them separate means a later edit to the case emails
// cannot quietly remove it.
function nudgeEmailHtml({
  name,
  copy,
  language,
  unsubscribe,
}: {
  name: string;
  copy: EmailMessage;
  language: Language;
  unsubscribe: string;
}) {
  const who = (name ?? "").trim();
  const greeting = language === "es" ? (who ? `Hola ${who},` : "Hola,") : who ? `Hi ${who},` : "Hi there,";
  const footer =
    language === "es"
      ? { why: "Recibe este correo porque creó una cuenta en BillFixr.", stop: "Dejar de recibir estos correos" }
      : { why: "You're getting this because you created a BillFixr account.", stop: "Stop receiving these emails" };

  return `<!DOCTYPE html>
<html lang="${language}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(copy.subject)}</title>
</head>
<body style="margin:0; padding:0; background-color:#f4fffa; font-family:Arial, Helvetica, sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4fffa; padding:40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px; width:100%; background-color:#ffffff; border-radius:24px; box-shadow:0 4px 24px rgba(0,0,0,0.06); overflow:hidden;">
          <tr>
            <td align="center" style="padding:40px 40px 24px;">
              <table role="presentation" cellpadding="0" cellspacing="0">
                <tr>
                  <td valign="middle" style="padding-right:8px;">
                    <img src="https://www.billfixr.com/logo-icon-green.png" width="28" height="28" alt="BillFixr" style="display:block;" />
                  </td>
                  <td valign="middle">
                    <span style="font-size:20px; font-weight:700; color:#0f7545;">Bill</span><span style="font-size:20px; font-weight:700; color:#eaa93f;">Fixr</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:0 40px 8px;">
              <h1 style="margin:0; font-size:22px; line-height:1.3; color:#003322; font-weight:700; text-align:center;">
                ${escapeHtml(copy.heading)}
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 40px 0;">
              <p style="margin:0; font-size:14px; line-height:1.6; color:#4d6276; text-align:center;">
                ${escapeHtml(greeting)} ${escapeHtml(copy.body)}
              </p>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:32px 40px 8px;">
              <table role="presentation" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="border-radius:999px; background-color:#0f7545;">
                    <a href="https://www.billfixr.com/dashboard"
                       style="display:inline-block; padding:14px 40px; font-size:14px; font-weight:700; color:#ffffff; text-decoration:none; border-radius:999px;">
                      ${escapeHtml(copy.cta)}
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:24px 40px 32px;">
              <p style="margin:0; font-size:11px; line-height:1.6; color:#a6b1bb; text-align:center;">
                ${escapeHtml(footer.why)}<br />
                <a href="${escapeHtml(unsubscribe)}" style="color:#a6b1bb; text-decoration:underline;">${escapeHtml(footer.stop)}</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
