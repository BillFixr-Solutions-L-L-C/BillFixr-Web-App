import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { fetchReplyAttachment } from "@/lib/automation-engine";
import { isBackendConfigured } from "@/lib/aiStack";
import { servedBillFile } from "@/lib/revisedBillFile";

// Streams a file the provider attached to one of their replies.
//
// Reported 2026-12-23, of a case whose screen read "The provider sent a
// full line-by-line bill. We're auditing it": the bill was nowhere. The
// engine pulled the attachment out to run the revised-bill check and
// dropped it, so every itemised statement a billing office sent -- the
// one document a dispute letter asks for by name -- was announced and
// never kept.
//
// This is NOT the corrected bill. That document is what the completion
// fee buys; a message that is the revised bill stores no attachment at
// all, so there is nothing reachable here that the fee withholds. The
// customer is already shown the text of every one of these replies.
//
// The engine trusts whoever holds the API key, so the ownership check
// here is the only thing standing between one customer and another's
// files -- the same rule as the revised-bill routes beside this one.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; messageId: string; index: string }> },
) {
  const { id, messageId, index } = await params;
  const asAttachment = new URL(request.url).searchParams.get("download") === "1";

  // A plain decimal position, and nothing else, before the engine is
  // troubled with it.
  //
  // Deliberately a pattern rather than Number(): Number() reads "1e3" as
  // 1000, " 1" as 1 and "" as 0, so a URL with an empty segment or a
  // padded one would resolve to a real attachment. Number.isInteger says
  // yes to every one of those.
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

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, user_id, negotiation_id")
    .eq("id", id)
    .single();
  // Same answer for "no such case" and "not yours".
  if (!caseRow || caseRow.user_id !== user.id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!caseRow.negotiation_id) {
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

  // Allowlisted, never echoed: the type and the name both come off an
  // email attachment, so they are chosen by whoever wrote to us.
  // Reflecting text/html here would be stored XSS. See
  // @/lib/revisedBillFile.
  const file = servedBillFile(upstream.headers.get("content-type"));
  return new Response(upstream.body, {
    headers: {
      "Content-Type": file.contentType,
      "Content-Disposition": `${asAttachment ? "attachment" : "inline"}; filename="provider-attachment-${position + 1}.${file.extension}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
