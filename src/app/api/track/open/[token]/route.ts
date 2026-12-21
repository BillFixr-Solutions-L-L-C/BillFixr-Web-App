import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  openEventId,
  PIXEL_GIF,
  PIXEL_HEADERS,
  SCANNER_GRACE_MS,
  verifyOpenPixelToken,
} from "@/lib/letterOpenPixel";

// The tracking pixel, served from BillFixr's own domain instead of Resend's
// tracking subdomain -- see src/lib/letterTracking.ts for why.
//
// It answers with the image whatever happens. A bad token, an unknown case
// and a database that is down all look identical from the outside: this is
// an endpoint anyone on the internet can call, and a different response for
// a real case id would turn it into an oracle for which cases exist. It is
// also embedded in mail already sent to third parties, so a broken-image
// icon in a hospital's inbox is a worse outcome than a lost open.

export const dynamic = "force-dynamic";

function pixel() {
  return new NextResponse(new Uint8Array(PIXEL_GIF), { status: 200, headers: PIXEL_HEADERS });
}

export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  const caseId = verifyOpenPixelToken(token);
  if (!caseId) return pixel();

  try {
    const admin = createAdminClient();
    const { data: caseRow } = await admin
      .from("cases")
      .select("id, letter_sent_at, letter_message_id")
      .eq("id", caseId)
      .maybeSingle();

    // A signed token for a case that no longer exists: the case was deleted
    // after the letter went out. Nothing to record.
    if (!caseRow) return pixel();

    const now = new Date();

    // A hit just after the appeal letter went out is the receiving mail
    // gateway scanning images, not a person.
    //
    // letter_sent_at is null on a case whose letters all came from the
    // automation engine, which sends on its own schedule and records
    // nothing here -- those are recorded without a grace window rather than
    // dropped. It is the weaker of the two paths and worth knowing about:
    // an engine letter's first scan is counted as an open.
    if (caseRow.letter_sent_at) {
      const sentAt = new Date(caseRow.letter_sent_at).getTime();
      if (!Number.isFinite(sentAt) || now.getTime() - sentAt < SCANNER_GRACE_MS) return pixel();
    }

    const { error } = await admin.from("letter_events").upsert(
      {
        id: openEventId(caseId, now),
        case_id: caseId,
        message_id: caseRow.letter_message_id ?? "self-hosted-pixel",
        type: "email.opened",
        occurred_at: now.toISOString(),
      },
      { onConflict: "id", ignoreDuplicates: true },
    );
    if (error) console.error("Could not record a letter open for case", caseId, error);
  } catch (err) {
    // The image is the job. A failure here costs one open.
    console.error("Letter open pixel failed for case", caseId, err);
  }

  return pixel();
}
