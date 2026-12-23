import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getDomainAccess, hasDomainAccess } from "@/lib/domainAccess";
import { fetchReplyAttachment } from "@/lib/automation-engine";
import { isBackendConfigured } from "@/lib/aiStack";
import { servedBillFile } from "@/lib/revisedBillFile";

// The same file the customer's route serves, for the team working the
// case.
//
// Staff need it for the job the case screen says is being done: the
// itemised statement is what the provider's line items are checked
// against, so "The provider sent a full line-by-line bill. We're
// auditing it" is a claim nobody could verify while the only way to the
// file was the customer's own route.
//
// Nothing here is withheld by the completion fee and nothing here needs
// to be: a message the engine recognised as the CORRECTED bill stores no
// attachment at all, so the document that fee buys is not reachable
// through this path for staff or customers. See @/lib/negotiationDocuments.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; messageId: string; index: string }> },
) {
  const { id, messageId, index } = await params;
  const asAttachment = new URL(request.url).searchParams.get("download") === "1";

  // A plain decimal position and nothing else. Number() reads "1e3" as
  // 1000, " 1" as 1 and "" as 0, and Number.isInteger says yes to all
  // three, so an empty or padded URL segment would resolve to a real
  // attachment.
  const position = /^\d+$/.test(index) ? Number(index) : NaN;
  if (!Number.isSafeInteger(position)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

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
  // Read access is enough to look at a file; nothing here writes.
  if (!hasDomainAccess(await getDomainAccess(supabase, "client_data"))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const { data: caseRow } = await supabase.from("cases").select("id, negotiation_id").eq("id", id).single();
  if (!caseRow?.negotiation_id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!isBackendConfigured("automation-engine")) {
    return NextResponse.json({ error: "The negotiation service is unavailable." }, { status: 503 });
  }

  let upstream: Response;
  try {
    upstream = await fetchReplyAttachment(caseRow.negotiation_id, messageId, position);
  } catch (err) {
    console.error("Could not reach the engine for an attachment on case", id, err);
    return NextResponse.json({ error: "The negotiation service is unavailable." }, { status: 502 });
  }

  if (!upstream.ok) {
    if (upstream.status !== 404) {
      console.error("Engine returned", upstream.status, "for an attachment on case", id);
    }
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  // Allowlisted, never echoed. The type and the name are both chosen by
  // whoever emailed us, and staff open these in the same browser session
  // that holds their admin cookie -- reflecting text/html here would be
  // stored XSS aimed at the most privileged reader in the product.
  const file = servedBillFile(upstream.headers.get("content-type"));
  return new Response(upstream.body, {
    headers: {
      "Content-Type": file.contentType,
      "Content-Disposition": `${asAttachment ? "attachment" : "inline"}; filename="provider-attachment-${position + 1}.${file.extension}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
