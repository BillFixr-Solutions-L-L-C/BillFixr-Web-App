import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { nothingIsOwed } from "@/lib/caseStatus";
import { watermarkDocument } from "@/lib/watermarkDocument";
import { isSuccessFeePaid } from "@/lib/successFeePaid";

// Case documents used to be handed out as signed storage URLs, which meant
// the bytes never passed through us and could not carry a watermark — the
// only mark was WatermarkOverlay, which is CSS on the screen and survives
// neither a download nor a screenshot. Serving them here lets a document
// taken away before the case completes carry the mark inside the file.
//
// The customer's own uploaded bill is deliberately NOT routed through
// here: it is their document, they already have it, and stamping it would
// protect nothing.
//
// A watermark is not a paywall. The corrected bill is the one document in
// here that is sold rather than marked -- it is the whole point of the
// success fee -- and this route was serving it to anyone who owned the
// case, viewable and downloadable, with the engine's paywall sitting
// uselessly beside it on a different route (reported 2026-12-21). The
// provider-emailed copy was locked; the identical copy staff uploaded by
// hand was not.

const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

function contentTypeFor(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Read as the user, so RLS decides whether this document is theirs
  // rather than this route trying to remember the rule.
  const { data: doc } = await supabase
    .from("case_documents")
    .select("id, type, filename, storage_url, user_id, case_id, cases(status)")
    .eq("id", id)
    .single();

  if (!doc || doc.user_id !== user.id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const caseRow = Array.isArray(doc.cases) ? doc.cases[0] : doc.cases;
  const caseStatus = caseRow?.status ?? "";
  // The watermark comes off when the case is PAID FOR, not when it stops
  // being active. This used to read isCaseCompleted(), which counts
  // `resolved` -- a case with an agreed reduction and the success fee
  // still outstanding. Every document on such a case came out unmarked.
  const inProgress = !nothingIsOwed(caseStatus);

  // The corrected bill is released when nothing is owed on the case:
  // either the fee has been paid, or the case ended in a way that charges
  // no fee and promises the file outright. Gating it on the payment
  // alone would lock it forever on a case that will never be charged.
  //
  // 402 rather than 404. The document is real and the customer is
  // entitled to know it exists; what is missing is the payment, and
  // saying so is the difference between a paywall and a bug.
  if (doc.type === "new_bill" && !nothingIsOwed(caseStatus)) {
    // Asked only when the status has not already answered it, and it can
    // still say yes: a paid fee whose webhook has not moved the status
    // yet should not re-lock a bill the customer has bought.
    const paid = Boolean(doc.case_id) && (await isSuccessFeePaid(supabase, doc.case_id));
    if (!paid) {
      return NextResponse.json({ error: "The revised bill unlocks once the fee is paid." }, { status: 402 });
    }
  }

  const admin = createAdminClient();
  const { data: blob, error } = await admin.storage.from("bills").download(doc.storage_url);
  if (error || !blob) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const original = new Uint8Array(await blob.arrayBuffer());
  const sourceType = contentTypeFor(doc.filename);

  const file = inProgress
    ? await watermarkDocument(original, sourceType, doc.filename)
    : { bytes: original, contentType: sourceType, filename: doc.filename };

  const asAttachment = new URL(request.url).searchParams.get("download") === "1";
  const disposition = asAttachment ? "attachment" : "inline";

  return new NextResponse(Buffer.from(file.bytes), {
    headers: {
      "Content-Type": file.contentType,
      "Content-Disposition": `${disposition}; filename="${file.filename.replace(/"/g, "")}"`,
      // Watermarking depends on case status, which changes — never let a
      // shared cache keep serving the marked copy after completion.
      "Cache-Control": "private, no-store",
    },
  });
}
