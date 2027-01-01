import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { fetchRevisedBillPdf, fetchRevisedBillText } from "@/lib/automation-engine";
import { isBackendConfigured } from "@/lib/aiStack";
import { repairCompletionUnlock } from "@/lib/completionUnlock";
import { buildLetterPdf } from "@/lib/letterPdf";
import { servedBillFile } from "@/lib/revisedBillFile";

// Two tries at the engine, each of up to a minute, and room to answer.
export const maxDuration = 180;

// The engine sleeps when idle and can be busy, and this is the bill the
// customer has just paid for: a paid bill said "The negotiation service is
// unavailable" on 2026-12-31. Only silence is tried again, never an answer.
async function fetchBill(negotiationId: string): Promise<Response> {
  let first: Response | null = null;
  try {
    first = await fetchRevisedBillPdf(negotiationId);
  } catch (err) {
    console.warn("The engine did not answer for a revised bill; trying once more.", err);
  }
  return first && first.status < 500 ? first : fetchRevisedBillPdf(negotiationId);
}

// Streams the hospital's revised bill PDF to the customer who owns the
// case. The engine holds the file and will not release it until the
// completion fee is paid, so this route does not re-implement that
// paywall — it passes the engine's 402 straight through.
//
// The engine trusts whoever holds the API key, so the ownership check
// here is the only thing standing between one customer and another
// customer's bill. INTEGRATION.md calls this out specifically: "Check
// that the signed-in user owns the case before calling it, including the
// PDF route."
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Same rule as the appeal letter: ?download=1 saves it, anything else
  // views it. The document list offers both, and before this the
  // Download beside the corrected bill opened it inline like the View
  // next to it.
  const asAttachment = new URL(request.url).searchParams.get("download") === "1";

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
    return NextResponse.json({ error: "There is no revised bill for this case." }, { status: 404 });
  }
  if (!isBackendConfigured("automation-engine")) {
    return NextResponse.json({ error: "The negotiation service is unavailable." }, { status: 503 });
  }

  let upstream: Response;
  try {
    upstream = await fetchBill(caseRow.negotiation_id);
    // Paid here, locked there. The webhook tells the engine the moment
    // the payment settles, and that one call can fail against a service
    // that sleeps and redeploys -- after which nothing else would ever
    // unlock the bill. Repaired from our own payment records, never
    // from the case status alone. See @/lib/completionUnlock.
    if (upstream.status === 402 && (await repairCompletionUnlock(id, caseRow.negotiation_id))) {
      upstream = await fetchBill(caseRow.negotiation_id);
    }
  } catch (err) {
    console.error("Could not reach the engine for the revised bill of case", id, err);
    return NextResponse.json({ error: "The negotiation service is unavailable." }, { status: 502 });
  }

  // 402 (fee unpaid) and 404 (the hospital sent no PDF) are both real
  // answers the customer should see, but the engine's body may name
  // internal paths, so only the status crosses over.
  if (upstream.status === 402) {
    return NextResponse.json({ error: "The revised bill unlocks once the fee is paid." }, { status: 402 });
  }
  if (!upstream.ok) {
    if (upstream.status !== 404) {
      console.error("Engine returned", upstream.status, "for the revised bill of case", id);
    }
    // 404 from the PDF route does not mean there is no bill. Plenty of
    // billing offices send the corrected statement in the body of an
    // email, and then the engine holds the document as text and nothing
    // ever showed it to the customer -- who had paid for it. Rendered
    // with the same builder the appeal letter uses, and without a
    // watermark, because this is the document they bought.
    if (upstream.status === 404) {
      try {
        const bill = await fetchRevisedBillText(caseRow.negotiation_id);
        if (bill.markdown) {
          const bytes = await buildLetterPdf(bill.markdown, null);
          return new NextResponse(Buffer.from(bytes), {
            headers: {
              "Content-Type": "application/pdf",
              "Content-Disposition": `${asAttachment ? "attachment" : "inline"}; filename="revised-bill-${id}.pdf"`,
              "Cache-Control": "private, no-store",
            },
          });
        }
      } catch (err) {
        console.error("Could not render the emailed revised bill of case", id, err);
      }
    }
    return NextResponse.json({ error: "The revised bill isn't available yet." }, { status: 404 });
  }

  // Streamed rather than buffered: this is a scan from a hospital and can
  // be large. The filename never comes from the engine's headers.
  //
  // It is only reachable at all once the fee is paid -- the engine's 402
  // above is what enforces that -- so a customer who asks to save a copy
  // of the bill they have bought gets one.
  //
  // Served as whatever it is, not as a PDF on principle: plenty of
  // billing offices scan the statement and attach a PNG or a JPEG, and a
  // PNG labelled application/pdf saves as a file that opens in nothing.
  // servedBillFile allowlists the types -- the engine's type comes from
  // an email attachment, so echoing it unchecked would be a stored XSS.
  const file = servedBillFile(upstream.headers.get("content-type"));
  return new Response(upstream.body, {
    headers: {
      "Content-Type": file.contentType,
      "Content-Disposition": `${asAttachment ? "attachment" : "inline"}; filename="revised-bill-${id}.${file.extension}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
