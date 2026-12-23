import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getDomainAccess, hasDomainAccess } from "@/lib/domainAccess";
import { fetchRevisedBillStaffPdf, fetchRevisedBillStaffText } from "@/lib/automation-engine";
import { buildLetterPdf } from "@/lib/letterPdf";
import { servedBillFile } from "@/lib/revisedBillFile";
import { isBackendConfigured } from "@/lib/aiStack";

// The corrected bill the provider sent back, for staff.
//
// Until this route existed there was no way for the team to open it. The
// admin case screen showed a "Received" row with no link, because the only
// route to the file was the customer's, and the engine answers that one
// with 402 until the completion fee is paid — whoever is asking. So the
// people whose job is to check the corrected bill against the agreed
// figure, before the customer is asked to pay anything, could not see the
// document they were checking.
//
// The fee withholds the bill from the customer. It was never meant to
// withhold it from us, which is why this goes to the engine's staff-pdf
// route instead of re-implementing the paywall or trying to pay around it.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const asAttachment = new URL(request.url).searchParams.get("download") === "1";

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
  // Read access is enough to look at a document; nothing here writes.
  if (!hasDomainAccess(await getDomainAccess(supabase, "client_data"))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, negotiation_id")
    .eq("id", id)
    .single();
  if (!caseRow) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!caseRow.negotiation_id) {
    return NextResponse.json({ error: "There is no corrected bill for this case." }, { status: 404 });
  }
  if (!isBackendConfigured("automation-engine")) {
    return NextResponse.json({ error: "The negotiation service is unavailable." }, { status: 503 });
  }

  let upstream: Response;
  try {
    upstream = await fetchRevisedBillStaffPdf(caseRow.negotiation_id);
  } catch (err) {
    console.error("Could not reach the engine for the corrected bill of case", id, err);
    return NextResponse.json({ error: "The negotiation service is unavailable." }, { status: 502 });
  }

  if (!upstream.ok) {
    // 402 should be impossible on this route — if it ever comes back, the
    // engine is serving the customer's gate to staff and that is worth
    // seeing in the logs rather than reading as "no bill yet".
    if (upstream.status !== 404) {
      console.error("Engine returned", upstream.status, "for the staff copy of the corrected bill of case", id);
    }
    // No PDF is not the same as no bill: a billing office that sends the
    // corrected statement in the body of an email leaves the engine
    // holding text and nothing else. Rendered with the appeal letter's
    // builder so staff can read the document they are checking.
    if (upstream.status === 404) {
      try {
        const bill = await fetchRevisedBillStaffText(caseRow.negotiation_id);
        if (bill.markdown) {
          const bytes = await buildLetterPdf(bill.markdown, null);
          return new NextResponse(Buffer.from(bytes), {
            headers: {
              "Content-Type": "application/pdf",
              "Content-Disposition": `${asAttachment ? "attachment" : "inline"}; filename="corrected-bill-${id.slice(0, 8)}.pdf"`,
              "Cache-Control": "private, no-store",
            },
          });
        }
      } catch (err) {
        console.error("Could not render the emailed corrected bill of case", id, err);
      }
    }
    return NextResponse.json({ error: "The corrected bill isn't available yet." }, { status: 404 });
  }

  // Streamed, not buffered: this is a scan from a hospital and can be
  // large. The filename never comes from the engine's headers.
  //
  // Served as whatever it is -- a scanned statement attached as a PNG or
  // a JPEG is as common as a PDF, and the team checking it against the
  // agreed figure needs it to open. See @/lib/revisedBillFile for why the
  // type is allowlisted rather than passed straight through.
  const file = servedBillFile(upstream.headers.get("content-type"));
  return new Response(upstream.body, {
    headers: {
      "Content-Type": file.contentType,
      "Content-Disposition": `${asAttachment ? "attachment" : "inline"}; filename="corrected-bill-${id.slice(0, 8)}.${file.extension}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
