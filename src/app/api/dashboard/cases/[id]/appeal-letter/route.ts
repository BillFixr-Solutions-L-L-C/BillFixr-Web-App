import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { buildLetterPdf } from "@/lib/letterPdf";
import { nothingIsOwed } from "@/lib/caseStatus";
import { auditBill, generateLetter, getAutomationEngineConfig } from "@/lib/automation-engine";
import { applyBillOverrides, storedBillData } from "@/lib/engineBillData";
import { withEngineRetry } from "@/lib/engineRetry";

export const maxDuration = 120;
export const MAX_LETTER_LENGTH = 20000;

// Opening the letter as a document.
//
// Until 2026-11-18 this route only had PATCH, so a customer could edit
// their appeal letter but never open it. The admin side has had a GET all
// along. The Active Case document list therefore had an "Appeal Letter"
// row with no link on it, and the only way to read the letter was to open
// the analysis -- the AI-generated document -- and find it as a card
// inside. Reported by Segun: "appeal letter is under AI generated docs
// instead of appeal letter."
//
// Watermarked while the case is still running, for the same reason the
// rest of the customer's documents are: the mark deters walking off with
// a document before the work is paid for. Once the case is completed it
// comes off, exactly as it does everywhere else.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, user_id, status, appeal_letter_text")
    .eq("id", id)
    .single();

  // One answer for "no such case" and "not yours", as everywhere else:
  // an id that is not yours should not be distinguishable from one that
  // does not exist.
  if (!caseRow || caseRow.user_id !== user.id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!caseRow.appeal_letter_text) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const bytes = await buildLetterPdf(
    caseRow.appeal_letter_text,
    // Marked until the case is paid for, not until it leaves the active
    // list. `resolved` is finished-looking with the fee outstanding.
    nothingIsOwed(caseRow.status) ? null : "BillFixr",
  );
  const asAttachment = new URL(request.url).searchParams.get("download") === "1";

  return new NextResponse(Buffer.from(bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${asAttachment ? "attachment" : "inline"}; filename="appeal-letter-${id.slice(0, 8)}.pdf"`,
      // The letter is editable until it is sent, so a cached copy could
      // show a version that was never the one posted.
      "Cache-Control": "private, no-store",
    },
  });
}

// Customers have no UPDATE path on cases under RLS (status and the AI
// columns must stay server-controlled), so saving an edited letter goes
// through here: ownership is checked with the session client, then only
// this one column is written with the service role.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { text } = await request.json();

  if (typeof text !== "string" || !text.trim() || text.length > MAX_LETTER_LENGTH) {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, user_id, letter_sent_at")
    .eq("id", id)
    .single();
  if (!caseRow || caseRow.user_id !== user.id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (caseRow.letter_sent_at) {
    return NextResponse.json({ error: "letter already sent" }, { status: 409 });
  }

  const admin = createAdminClient();
  const { error } = await admin.from("cases").update({ appeal_letter_text: text }).eq("id", id);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}

// Drafts the formal dispute letter asynchronously so the post-payment scan
// spinner never blocks waiting on LLM letter generation. Idempotent unless
// `{ force: true }` is passed (e.g. after a Re-scan).
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const reqBody = await request.json().catch(() => null);
  const force = Boolean(reqBody && typeof reqBody === "object" && (reqBody as { force?: unknown }).force === true);

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select(
      "id, user_id, bill_id, appeal_letter_text, letter_sent_at, admin_analysis, bills(id, provider_name, service_date, statement_date)",
    )
    .eq("id", id)
    .single();
  const bill = Array.isArray(caseRow?.bills) ? caseRow.bills[0] : caseRow?.bills;
  if (!caseRow || caseRow.user_id !== user.id || !bill) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (caseRow.letter_sent_at) {
    return NextResponse.json({ error: "letter already sent" }, { status: 409 });
  }
  if (caseRow.appeal_letter_text && !force) {
    return NextResponse.json({ ok: true, text: caseRow.appeal_letter_text, alreadyGenerated: true });
  }
  if (!getAutomationEngineConfig()) {
    return NextResponse.json({ error: "Letter drafting isn't available right now." }, { status: 503 });
  }

  const admin = createAdminClient();
  const { data: cached } = await admin
    .from("bill_extractions")
    .select("engine_result, result")
    .eq("bill_id", bill.id)
    .maybeSingle();

  const billData = storedBillData(cached);
  if (!billData) {
    return NextResponse.json({ error: "This bill hasn't been read yet." }, { status: 409 });
  }

  const effectiveBillData = applyBillOverrides(billData, {
    providerName: bill.provider_name,
    serviceDate: bill.service_date,
    statementDate: bill.statement_date,
  });

  const deadline = Date.now() + 100_000;
  let draftLetter: string | null = null;
  try {
    const audit = await withEngineRetry(() => auditBill(effectiveBillData), {
      deadline,
      attempts: 4,
      retryTransient: true,
    });
    const generated = await withEngineRetry(
      () =>
        generateLetter(
          audit,
          audit.settlement_options?.aggressive_offer ?? audit.settlement_options?.fair_market_offer ?? 0,
          "fair_market",
          // The deterministic letter, with the itemised breakdown table.
          //
          // This drafted the letter with the model until 2026-12-23, and
          // the breakdown went missing: the system prompt asks for the
          // table but the drafting model is not reliable about producing
          // one. It is not only a preview either -- a supplied draft of
          // 120 characters or more is what /api/negotiations/start
          // actually sends, so the table was missing from the letter the
          // provider received as well as from the one the customer read.
          //
          // The customer can still edit it before Proceed; PATCH on this
          // route is untouched. What changed is the starting text.
          true,
        ),
      { deadline, attempts: 3, retryTransient: true },
    );
    draftLetter = generated?.letter_markdown?.trim() || null;
  } catch (err) {
    console.error("Async appeal letter generation failed for case", id, err);
    return NextResponse.json(
      { error: "We couldn't draft your appeal letter right now. Please try again." },
      { status: 502 },
    );
  }

  if (!draftLetter) {
    return NextResponse.json(
      { error: "We couldn't draft your appeal letter right now. Please try again." },
      { status: 502 },
    );
  }

  const existingAdmin =
    caseRow.admin_analysis && typeof caseRow.admin_analysis === "object"
      ? (caseRow.admin_analysis as Record<string, unknown>)
      : null;
  const updatePayload: Record<string, unknown> = { appeal_letter_text: draftLetter };
  if (existingAdmin) {
    updatePayload.admin_analysis = { ...existingAdmin, replyDrafts: [draftLetter] };
  }

  const { error: updateError } = await admin.from("cases").update(updatePayload).eq("id", id);
  if (updateError) {
    return NextResponse.json({ error: updateError.message }, { status: 500 });
  }

  return NextResponse.json({ ok: true, text: draftLetter });
}
