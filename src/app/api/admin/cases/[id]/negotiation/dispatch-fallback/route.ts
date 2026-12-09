import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { AutomationEngineError, dispatchFallbackChannel } from "@/lib/automation-engine";
import { withEngineRetry } from "@/lib/engineRetry";
import { getDomainAccess, hasFullDomainAccess } from "@/lib/domainAccess";
import { isBackendConfigured } from "@/lib/aiStack";

const CHANNELS = new Set(["efax", "certified_mail"]);

// Dispatches a case's dispute letter via e-Fax (Phaxio) or Certified Postal Mail (Lob)
// when a hospital publishes no billing email or email bounces.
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
  if (!hasFullDomainAccess(await getDomainAccess(supabase, "negotiation"))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!isBackendConfigured("automation-engine")) {
    return NextResponse.json({ error: "The negotiation service is unavailable." }, { status: 503 });
  }

  let body: { channel?: unknown; faxNumber?: unknown; mailingAddress?: unknown };
  try {
    body = (await request.json()) as { channel?: unknown; faxNumber?: unknown; mailingAddress?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }

  const channel = typeof body.channel === "string" ? body.channel.trim().toLowerCase() : "";
  if (!CHANNELS.has(channel)) {
    return NextResponse.json({ error: "Channel must be efax or certified_mail." }, { status: 400 });
  }
  const faxNumber = typeof body.faxNumber === "string" ? body.faxNumber.trim() : "";
  const mailingAddress = typeof body.mailingAddress === "string" ? body.mailingAddress.trim() : "";

  if (channel === "efax" && !faxNumber) {
    return NextResponse.json({ error: "Enter a hospital billing fax number." }, { status: 400 });
  }
  if (channel === "certified_mail" && !mailingAddress) {
    return NextResponse.json({ error: "Enter the hospital billing mailing address." }, { status: 400 });
  }

  const { data: caseRow } = await supabase
    .from("cases")
    .select("id, negotiation_id, appeal_letter_text")
    .eq("id", id)
    .single();
  if (!caseRow) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!caseRow.negotiation_id) {
    return NextResponse.json({ error: "No negotiation has been started for this case." }, { status: 409 });
  }

  try {
    const dispatched = await withEngineRetry(
      async () => {
        try {
          return await dispatchFallbackChannel(caseRow.negotiation_id as string, {
            channel: channel as "efax" | "certified_mail",
            faxNumber: faxNumber || undefined,
            mailingAddress: mailingAddress || undefined,
            letterMarkdown:
              typeof caseRow.appeal_letter_text === "string" && caseRow.appeal_letter_text.trim()
                ? caseRow.appeal_letter_text.trim()
                : undefined,
          });
        } catch (err) {
          // A 503 carrying "not configured" is a permanent configuration gap,
          // not a transient Render shed — do not retry it.
          if (err instanceof AutomationEngineError && err.status === 503 && /not configured/i.test(err.detail)) {
            throw Object.assign(new Error(err.message), { unconfigured: true });
          }
          throw err;
        }
      },
      { deadline: Date.now() + 90_000 },
    );
    return NextResponse.json({ ok: true, receipt: dispatched.receipt });
  } catch (err) {
    if (err && typeof err === "object" && "unconfigured" in err) {
      return NextResponse.json(
        {
          error:
            channel === "efax"
              ? "e-Fax is not configured on the automation engine yet (set PHAXIO_API_KEY and PHAXIO_API_SECRET)."
              : "Certified mail is not configured on the automation engine yet (set LOB_API_KEY and RETURN_ADDRESS_*).",
        },
        { status: 503 },
      );
    }
    if (err instanceof AutomationEngineError && err.status === 400) {
      return NextResponse.json({ error: "Check the destination details and try again." }, { status: 400 });
    }
    console.error("Fallback dispatch failed for case", id, err);
    return NextResponse.json(
      { error: "We couldn't dispatch the fallback letter. Please try again." },
      { status: 502 },
    );
  }
}
