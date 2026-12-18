import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getDomainAccess, hasDomainAccess } from "@/lib/domainAccess";
import { engineLetterResponseHeaders, renderEngineLetter } from "@/lib/engineLetterPdf";

export const maxDuration = 60;

// The same letter, for the team working the case, and deliberately
// without a watermark: the mark deters a customer walking off with a
// document before paying, which has no meaning for staff.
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

  const { data: caller } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (caller?.role !== "admin") {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  // Read access is enough to look at a letter; nothing here writes.
  if (!hasDomainAccess(await getDomainAccess(supabase, "client_data"))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const { data: caseRow } = await supabase.from("cases").select("id, negotiation_id").eq("id", id).single();
  if (!caseRow) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const letter = await renderEngineLetter(caseRow.negotiation_id, messageId, null);
  if (!letter) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const asAttachment = new URL(request.url).searchParams.get("download") === "1";
  return new NextResponse(Buffer.from(letter.bytes), {
    headers: engineLetterResponseHeaders(letter.filename, asAttachment),
  });
}
