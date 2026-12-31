import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getDomainAccess, hasFullDomainAccess } from "@/lib/domainAccess";
import { isBackendConfigured } from "@/lib/aiStack";
import { addNewBillByStaff, AutomationEngineError } from "@/lib/automation-engine";
import { isCaseDocumentType } from "@/lib/caseDocuments";
import { syncCaseFromNegotiation } from "@/lib/caseStatusSync";

const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = ["application/pdf", "image/png", "image/jpeg"];

// Duck-typed rather than `instanceof File`: the File that comes back from
// request.formData() is constructed by undici, which is a different realm
// from any other File the process may hold, so instanceof can be false for
// a perfectly good upload.
function isUploadedFile(value: FormDataEntryValue | null): value is File {
  if (typeof value !== "object" || value === null) return false;
  const f = value as File;
  return typeof f.size === "number" && typeof f.type === "string" && typeof f.name === "string";
}

// Staff upload the documents that arrive from the provider (new bill,
// acknowledgement, provider response, follow-up letter). Files go into the
// customer's own folder in the existing `bills` bucket, so the bucket's
// read policy already lets that customer — and only that customer — see
// them alongside their bill.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const { data: caller } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (caller?.role !== "admin") {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!hasFullDomainAccess(await getDomainAccess(supabase, "client_data"))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const form = await request.formData();
  const type = form.get("type");
  const file = form.get("file");
  const receivedOn = form.get("receivedOn");
  const adjustedTotal = form.get("adjustedTotal");

  if (!isCaseDocumentType(type)) {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }
  if (!isUploadedFile(file) || file.size === 0) {
    return NextResponse.json({ error: "Choose a file to upload." }, { status: 400 });
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json({ error: "That file is too large (max 10MB)." }, { status: 400 });
  }
  if (!ALLOWED_TYPES.includes(file.type)) {
    return NextResponse.json({ error: "Only PDF, PNG and JPEG files are supported." }, { status: 400 });
  }
  if (receivedOn !== null && typeof receivedOn === "string" && receivedOn && !/^\d{4}-\d{2}-\d{2}$/.test(receivedOn)) {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }

  // A New Bill puts "Pay to open" in front of the customer, so it has to be
  // one: a photo of the old bill was filed here on 2026-12-23 and the
  // customer was asked to pay for the bill they already had.
  let newBalance: number | null = null;
  if (type === "new_bill") {
    newBalance = typeof adjustedTotal === "string" && adjustedTotal.trim() ? Number(adjustedTotal) : NaN;
    if (!Number.isFinite(newBalance) || newBalance < 0) {
      return NextResponse.json({ error: "Enter the balance shown on the new bill." }, { status: 400 });
    }
    // It sets what the customer is charged, like pricing an emailed one.
    if (!hasFullDomainAccess(await getDomainAccess(supabase, "negotiation"))) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, user_id, status, negotiation_id, savings_found, adjusted_total, last_provider_reply_at")
    .eq("id", id)
    .single();
  if (!caseRow) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  if (newBalance !== null) return addNewBill(supabase, caseRow, file, newBalance, user.id);

  const admin = createAdminClient();
  const safeName = file.name.replace(/[^\w.\-]+/g, "_").slice(-100);
  const path = `${caseRow.user_id}/case-documents/${id}/${Date.now()}-${safeName}`;

  const { error: uploadError } = await admin.storage
    .from("bills")
    .upload(path, file, { contentType: file.type, upsert: false });
  if (uploadError) {
    return NextResponse.json({ error: uploadError.message }, { status: 500 });
  }

  const { data: inserted, error: insertError } = await admin
    .from("case_documents")
    .insert({
      case_id: id,
      user_id: caseRow.user_id,
      type,
      filename: file.name,
      storage_url: path,
      size_bytes: file.size,
      received_on: typeof receivedOn === "string" && receivedOn ? receivedOn : null,
      created_by: user.id,
    })
    .select("id")
    .single();
  if (insertError) {
    // Don't leave an orphaned object behind if the row didn't land.
    await admin.storage.from("bills").remove([path]);
    return NextResponse.json({ error: insertError.message }, { status: 500 });
  }

  await logUpload(supabase, user.id, id, file.name);

  return NextResponse.json({ ok: true, id: inserted.id });
}

type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

async function logUpload(supabase: SupabaseClient, actorId: string, caseId: string, filename: string) {
  const { data: actor } = await supabase.from("profiles").select("name").eq("id", actorId).single();
  await createAdminClient().from("admin_activity_log").insert({
    actor_id: actorId,
    actor_name: actor?.name ?? "Admin",
    action: "uploaded_case_document",
    target_id: caseId,
    target_name: filename,
  });
}

// A New Bill goes to the engine, not into case_documents. The engine holds
// the fee and the lock, so a bill it has not been given cannot be paid for:
// the customer was shown "Pay to open", told nothing was owed, and still
// could not open it (found 2026-12-31).
async function addNewBill(
  supabase: SupabaseClient,
  caseRow: Parameters<typeof syncCaseFromNegotiation>[1] & { negotiation_id: string | null },
  file: File,
  balance: number,
  actorId: string,
) {
  const { id } = caseRow;
  if (!caseRow.negotiation_id) {
    return NextResponse.json(
      { error: "No dispute has been started for this case, so there is no old balance to compare a new bill with." },
      { status: 409 },
    );
  }
  if (!isBackendConfigured("automation-engine")) {
    return NextResponse.json({ error: "The negotiation service is unavailable." }, { status: 503 });
  }

  let negotiation;
  try {
    negotiation = await addNewBillByStaff(caseRow.negotiation_id, { filename: file.name, bytes: file, balance });
  } catch (err) {
    if (err instanceof AutomationEngineError) {
      if (err.status === 404) {
        return NextResponse.json({ error: "The negotiation service has no record of this case." }, { status: 409 });
      }
      if (err.status === 400 || err.status === 409) {
        return NextResponse.json({ error: err.reason }, { status: err.status });
      }
    }
    console.error("Could not add the new bill for case", id, err);
    return NextResponse.json({ error: "We couldn't add the new bill. Please try again in a minute." }, { status: 502 });
  }

  await logUpload(supabase, actorId, id, file.name);
  // Writes the saving and tells the customer. The engine holds both, so
  // the next read of the case repeats this if it fails.
  try {
    await syncCaseFromNegotiation(createAdminClient(), caseRow, negotiation);
  } catch (err) {
    console.error("Added the new bill but could not sync case", id, err);
  }
  return NextResponse.json({ ok: true });
}
