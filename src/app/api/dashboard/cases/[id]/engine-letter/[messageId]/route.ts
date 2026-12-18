import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { isCaseCompleted } from "@/lib/caseStatus";
import { engineLetterResponseHeaders, renderEngineLetter } from "@/lib/engineLetterPdf";

export const maxDuration = 60;

// A letter the engine sent on this case, for the customer to read.
//
// Until now there was nowhere to serve one from, so the "Follow Up Letter"
// row on the Active Case flow stayed greyed out even on a case where the
// engine had already written to the provider asking for the itemized bill
// and the documentation for each disputed item. The case said the letter
// had been sent and offered no way to see it (reported 2026-12-18).
//
// Watermarked while the case is running, exactly like the appeal letter
// and the provider documents -- the mark comes off once the case is
// completed.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; messageId: string }> },
) {
  const { id, messageId } = await params;
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, user_id, status, negotiation_id")
    .eq("id", id)
    .single();

  // One answer for "no such case" and "not yours", as everywhere else.
  if (!caseRow || caseRow.user_id !== user.id) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const letter = await renderEngineLetter(
    caseRow.negotiation_id,
    messageId,
    isCaseCompleted(caseRow.status) ? null : "BillFixr",
  );
  if (!letter) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const asAttachment = new URL(request.url).searchParams.get("download") === "1";
  return new NextResponse(Buffer.from(letter.bytes), {
    headers: engineLetterResponseHeaders(letter.filename, asAttachment),
  });
}
