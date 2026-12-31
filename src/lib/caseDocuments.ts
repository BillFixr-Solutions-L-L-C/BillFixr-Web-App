import type { SupabaseClient } from "@supabase/supabase-js";
import type { EngineLetter, ProviderBill, ProviderReply } from "@/lib/negotiationDocuments";

// The document list on a case (Figma "Completed Case" detail). Three rows
// are derived from data the app already holds — the uploaded bill, the
// appeal letter and the analysis — and the rest are real files staff
// upload into case_documents as the provider sends them.

export const CASE_DOCUMENT_TYPES = [
  "new_bill",
  "acknowledgement_letter",
  "acknowledgement_sent",
  "provider_response",
  "follow_up_letter",
] as const;

export type CaseDocumentType = (typeof CASE_DOCUMENT_TYPES)[number];

export const CASE_DOCUMENT_LABELS: Record<CaseDocumentType, string> = {
  new_bill: "New Bill",
  // Two acknowledgements, in opposite directions, and they are not the
  // same document. The provider acknowledging our dispute is one; the
  // letter WE send once they accept -- "SETTLEMENT ACCEPTANCE & REQUEST
  // FOR REVISED BILL", dispatched by settle_and_request_revised_bill in
  // the engine -- is the other. The outbound one was being sent all
  // along and appeared nowhere on the case (2026-12-03).
  acknowledgement_letter: "Acknowledgement Letter",
  acknowledgement_sent: "Acknowledgement Sent",
  provider_response: "Provider Responses",
  follow_up_letter: "Follow Up Letter",
};

// The order these actually happen in: the analysis produces the appeal
// letter, the provider responds to it, we acknowledge and follow up if
// needed, and the corrected bill is the last thing to arrive.
const TYPE_ORDER: CaseDocumentType[] = [
  "provider_response",
  "acknowledgement_letter",
  "follow_up_letter",
  // Last before the corrected bill: we only acknowledge once they accept,
  // and the revised bill is what we ask for in that same letter.
  "acknowledgement_sent",
  "new_bill",
];

export type CaseDocumentRow = {
  id: string;
  label: string;
  /** The real filename, shown under the label where it is useful (admin). */
  sublabel?: string | null;
  status: "Uploaded" | "Sent" | "Generated" | "Received";
  date: string | null;
  sizeLabel: string | null;
  previewUrl: string | null;
  downloadUrl: string | null;
  // Rows the case hasn't produced yet still render, greyed out, so the
  // customer can see what the process will produce.
  available: boolean;
  /**
   * The document exists and we are holding it back, which is not the same
   * as not having it. Only the corrected bill is ever locked: it is the
   * thing the success fee buys, so it is listed as received -- with its
   * real arrival date -- and served once the fee is paid.
   *
   * Without this a locked row is indistinguishable from an empty one:
   * same greyed-out View, same greyed-out Download, and nothing saying
   * why.
   */
  locked?: boolean;
  /**
   * Locked, and there is no fee to pay yet either: the provider's bill is
   * here but nobody has established what it saves. Saying "unlocks once
   * the fee is paid" would point the customer at a payment that does not
   * exist.
   */
  awaitingPrice?: boolean;
};

/**
 * Whether this row's state is something only the automation engine can tell
 * us. The greyed-out placeholders are exactly those rows: every one of them
 * is filled either by a letter the engine sent or by a reply it read. The
 * bill, the analysis and the appeal letter come from the case record itself,
 * so they are still knowable with the engine down.
 *
 * It matters because "Not yet available" is a claim about the case, and with
 * the engine unreachable we are not in a position to make it.
 */
export function dependsOnEngine(row: CaseDocumentRow): boolean {
  return !row.available && row.id.startsWith("pending-");
}

export function isCaseDocumentType(value: unknown): value is CaseDocumentType {
  return typeof value === "string" && (CASE_DOCUMENT_TYPES as readonly string[]).includes(value);
}

// Figma shows a size under each document. Only stored files have one —
// derived rows (appeal letter, analysis) aren't files, so they show none
// rather than a made-up number.
export function formatFileSize(bytes: number | null | undefined): string | null {
  if (bytes == null || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes}b`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}kb`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}mb`;
}

const SIGNED_URL_TTL_SECONDS = 3600;

async function sign(supabase: SupabaseClient, path: string, filename: string) {
  const [{ data: preview }, { data: download }] = await Promise.all([
    supabase.storage.from("bills").createSignedUrl(path, SIGNED_URL_TTL_SECONDS),
    supabase.storage.from("bills").createSignedUrl(path, SIGNED_URL_TTL_SECONDS, { download: filename }),
  ]);
  return { previewUrl: preview?.signedUrl ?? null, downloadUrl: download?.signedUrl ?? null };
}

export type CaseDocumentSource = {
  bill: { filename: string; storage_url: string | null; uploaded_at: string } | null;
  appealLetterText: string | null;
  letterSentAt: string | null;
  hasAnalysis: boolean;
  analysisDate: string | null;
  // Staff see the same list, but not through the customer's route: that
  // route watermarks anything taken before the case is paid for, and a
  // watermark aimed at the customer has no business on the copy the team
  // reads. Signed storage URLs instead, which the bills bucket policy
  // already grants an admin with client_data access.
  signStored?: boolean;
  // Where the analysis of the bill can be read. It is a page rather than
  // a file, so the row links instead of previewing, and a caller with
  // nowhere to send the customer passes nothing and the row stays
  // link-less.
  analysisUrl?: string | null;
  // Where the appeal letter can be read, when the caller has somewhere to
  // serve it from. The customer reads it on the Active Case screen rather
  // than as a file, so they pass nothing and the row stays link-less.
  appealLetterUrl?: string | null;
  // Shows the stored filename under each provider document. Staff work
  // with the files themselves; the customer only needs the label.
  showFilenames?: boolean;
  // The letters the automation engine has already sent on this case --
  // the rebuttal asking for the itemized bill, the cadence follow-ups,
  // the counter-offers, the acceptance. None of these is a file anybody
  // uploaded, so until 2026-12-18 the rows that stand for them stayed
  // greyed out as "not available yet" on cases where the letter had
  // demonstrably gone out, because `stored` was the only place this
  // function looked. See src/lib/negotiationDocuments.ts.
  engineLetters?: EngineLetter[];
  // Where to serve one of those letters from, given its message id. A
  // caller with no route for them passes nothing and the rows render
  // without links rather than pointing at a 404.
  engineLetterUrl?: (messageId: string) => string;
  // What the provider wrote back. Like the letters above, a reply is a
  // message in the engine and never a file, so the "Provider Responses"
  // row sat permanently at "Not available yet" on any case where the
  // reply had not also been uploaded by hand -- including a COMPLETED
  // case, which then told the customer their provider never answered
  // while the Active Case screen was showing the answer (2026-12-18).
  providerReplies?: ProviderReply[];
  // Where the replies are rendered on the calling page. An in-page
  // anchor, because a provider's email is read on the case, not opened
  // as a file. A caller that renders no replies passes nothing and the
  // row says Received without offering a link.
  providerReplyAnchor?: string;
  // The corrected bill the provider sent back, as the engine knows it.
  //
  // Like the engine's letters and the provider's replies above, this is
  // never a file anybody uploaded -- the hospital emails it and the
  // engine reads it out of its own inbox. So the "New Bill" row sat at
  // "Not available yet" on cases where the bill had demonstrably
  // arrived, which is the third time this same gap has been found in
  // this list (reported 2026-12-21: "Hospital sent the new bill but it
  // wasn't uploaded to the client profile").
  //
  // The row is listed whether or not the fee is paid, because whether
  // the provider has answered is not a question the customer should have
  // to pay to have answered truthfully. What the fee buys is the file --
  // see `completionFeePaid`.
  revisedBill?: { receivedAt: string | null; hasPdf: boolean } | null;
  // Where that bill can be served from. A caller with no route for it
  // passes nothing and the row renders without links rather than
  // pointing at a 404 -- same rule as the engine letters.
  revisedBillUrl?: string | null;
  // The itemised, line-by-line statements the provider has sent -- the
  // document our dispute letter asks for by name.
  //
  // Not the corrected bill, and listed separately for the reason spelled
  // out on `providerBills` in src/lib/negotiationDocuments.ts: the
  // corrected bill carries a reduction the completion fee is a share of,
  // and an itemised statement carries no reduction at all. A case can
  // hold one, both or neither, and until 2026-12-23 the itemised bill
  // was not even kept -- the screen read "The provider sent a full
  // line-by-line bill. We're auditing it" above nothing.
  providerBills?: ProviderBill[];
  // Where one of those is served from, given the reply it arrived on and
  // its position. A caller with no route passes nothing and the rows
  // render without links rather than pointing at a 404 -- the same rule
  // as the engine letters.
  providerBillUrl?: (messageId: string, index: number) => string;
  /**
   * Whether the success fee on this case has been paid.
   *
   * The corrected bill IS the thing the fee buys, so it is the one
   * document in this list that is withheld rather than merely
   * watermarked -- and that applies however it arrived. The engine
   * enforces it for the bill a provider emailed, but a bill staff
   * uploaded by hand goes into `case_documents` like any other file and
   * was served to the customer with no fee check at all: watermarked,
   * viewable and downloadable (reported 2026-12-21).
   *
   * Left undefined this reads as NOT paid, which locks the row. That is
   * the safe direction for a default: a caller that has forgotten to
   * establish payment withholds a document it could have shown, rather
   * than giving away the one the business runs on.
   */
  completionFeePaid?: boolean;
  stored: {
    id: string;
    type: string;
    filename: string;
    storage_url: string;
    size_bytes: number | null;
    received_on: string | null;
    created_at: string;
  }[];
};

export async function buildCaseDocumentRows(
  supabase: SupabaseClient,
  source: CaseDocumentSource,
): Promise<CaseDocumentRow[]> {
  const rows: CaseDocumentRow[] = [];

  if (source.bill) {
    const signed = source.bill.storage_url
      ? await sign(supabase, source.bill.storage_url, source.bill.filename)
      : { previewUrl: null, downloadUrl: null };
    // Named for what it is, like every other row. It used to carry the
    // raw filename as its label — "Screen Shot 2026-10-23 at 5.40.05
    // PM.png" beside "Appeal Letter" and "Provider Responses" — which
    // read as some stray upload rather than the bill the case is about.
    // The filename stays underneath, where it is still useful and no
    // longer the only thing identifying the row.
    rows.push({
      id: "original-bill",
      label: "Original Bill",
      sublabel: source.bill.filename,
      status: "Uploaded",
      date: source.bill.uploaded_at,
      sizeLabel: null,
      ...signed,
      available: Boolean(signed.previewUrl),
    });
  }

  rows.push({
    id: "analysis",
    label: "Analysis Generated",
    status: "Generated",
    // No date until there is an analysis. The caller passes the case's
    // creation date, which is not when an analysis was generated — on a
    // case with none it put a date beside "Not available yet", which
    // reads as something that happened.
    date: source.hasAnalysis ? source.analysisDate : null,
    sizeLabel: null,
    previewUrl: source.hasAnalysis ? (source.analysisUrl ?? null) : null,
    downloadUrl: null,
    available: source.hasAnalysis,
  });

  // Drafted AND sent. Keying this off the text alone showed an enabled,
  // clickable "Appeal Letter" row from the moment the AI wrote a draft --
  // before the customer had re-scanned or pressed Proceed, and before any
  // provider had seen a word of it (reported 2026-12-18). The letter is
  // also still editable up to that point, so what the row offered was a
  // version that was never the one posted.
  const hasLetter = Boolean(source.appealLetterText && source.letterSentAt);
  rows.push({
    id: "appeal-letter",
    label: "Appeal Letter",
    status: "Sent",
    date: source.letterSentAt,
    sizeLabel: null,
    previewUrl: hasLetter && source.appealLetterUrl ? source.appealLetterUrl : null,
    downloadUrl: hasLetter && source.appealLetterUrl ? `${source.appealLetterUrl}?download=1` : null,
    available: hasLetter,
  });

  const engineLetters = source.engineLetters ?? [];
  const replies = source.providerReplies ?? [];
  // Undefined means the caller never established it, which is treated as
  // unpaid -- see `completionFeePaid`.
  const feePaid = source.completionFeePaid === true;
  // Which greyed-out placeholders an engine letter already answers for.
  const filledSlots = new Set(engineLetters.map((l) => l.slot).filter((s): s is CaseDocumentType => s !== null));

  const engineRows: CaseDocumentRow[] = engineLetters.map((letter) => {
    const url = source.engineLetterUrl?.(letter.id) ?? null;
    return {
      id: `engine-${letter.id}`,
      label: letter.label,
      sublabel: source.showFilenames ? letter.subject : null,
      status: "Sent",
      date: letter.sentAt,
      sizeLabel: null,
      previewUrl: url,
      downloadUrl: url ? `${url}?download=1` : null,
      // The letter went out. Whether this caller can serve it is a
      // separate question from whether it exists, and a row that says
      // "not available yet" about a letter the provider has already read
      // is the bug being fixed here.
      available: true,
    };
  });

  for (const type of TYPE_ORDER) {
    // The corrected bill is the last thing to arrive, so everything we
    // sent belongs above it.
    if (type === "new_bill") {
      rows.push(...engineRows);

      // Above the corrected bill, because that is the order they arrive
      // in: we demand the itemised statement in the dispute letter, and
      // only ask for a reissued bill once a reduction is agreed.
      //
      // A plain itemised statement is never locked. The fee buys the
      // reduction, and this document is not it -- see `providerBills`. Withholding the statement we asked
      // for on the customer's behalf until they paid a share of a saving
      // nobody has made yet would be the 2026-12-21 fault over again,
      // charging for a document that does not represent what was sold.
      //
      // A bill the engine is withholding is the exception, and is not
      // listed here for anyone who has yet to pay: it is the New Bill,
      // below. A paid customer and the team see its pages like any other.
      const bills = source.providerBills ?? [];
      const withheld = feePaid ? [] : bills.filter((b) => b.locked);
      for (const bill of bills.filter((b) => !withheld.includes(b))) {
        const url = source.providerBillUrl?.(bill.messageId, bill.index) ?? null;
        rows.push({
          id: `provider-bill-${bill.messageId}-${bill.index}`,
          label: bill.repeat ? "Same Bill Sent Again" : "Itemised Bill",
          sublabel: source.showFilenames ? bill.filename : null,
          status: "Received",
          date: bill.receivedAt,
          sizeLabel: formatFileSize(bill.size),
          previewUrl: url,
          downloadUrl: url ? `${url}?download=1` : null,
          // The provider sent it. Whether this caller has a route to
          // serve it from is a separate question from whether it exists.
          available: true,
        });
      }

      const revised = source.revisedBill;
      if (!revised && withheld.length > 0) {
        // It has arrived, which is the question this row answers. One row
        // for all its pages, and no links: the engine would refuse them.
        rows.push({
          id: "withheld-bill",
          label: CASE_DOCUMENT_LABELS.new_bill,
          status: "Received",
          date: withheld[withheld.length - 1]!.receivedAt,
          sizeLabel: null,
          previewUrl: null,
          downloadUrl: null,
          available: true,
          locked: true,
          awaitingPrice: true,
        });
        if (!source.stored.some((d) => d.type === type)) continue;
      }
      if (revised) {
        // Linked once the fee has been paid. NOT also gated on
        // `hasPdf`: a provider who sends the corrected statement in the
        // body of an email leaves us holding text and no attachment, and
        // this row then said "Received" beside two dead buttons on a
        // document the customer had already paid for (reported
        // 2026-12-23). The route renders that text, so a bill that is
        // available at all has something to serve. A link that answers
        // 402 is still worse than no link, which is what `locked` is
        // for, so the fee check stays.
        const url = feePaid ? (source.revisedBillUrl ?? null) : null;
        rows.push({
          id: "revised-bill",
          label: CASE_DOCUMENT_LABELS.new_bill,
          status: "Received",
          // The engine records when it read the bill. Null on a
          // negotiation old enough to predate that column, and a null
          // date renders as a dash rather than as today.
          date: revised.receivedAt,
          sizeLabel: null,
          previewUrl: url,
          downloadUrl: url ? `${url}?download=1` : null,
          available: true,
          locked: !feePaid,
        });
        // A new_bill that WAS uploaded still renders below, on its own
        // row -- the same rule as provider_response. Staff uploading a
        // scan by hand and the provider emailing one are two different
        // events and the case should show both.
        if (!source.stored.some((d) => d.type === type)) continue;
      }
    }

    // A reply the engine read fills this row even with nothing uploaded.
    if (type === "provider_response" && replies.length > 0) {
      rows.push({
        id: "provider-replies",
        label: CASE_DOCUMENT_LABELS.provider_response,
        sublabel: source.showFilenames ? replies[0].subject : null,
        status: "Received",
        // The newest, because providerReplies() returns newest first and
        // what this row dates is when we last heard from them.
        date: replies[0].receivedAt,
        sizeLabel: null,
        previewUrl: source.providerReplyAnchor ?? null,
        downloadUrl: null,
        available: true,
      });
      // A provider_response that WAS uploaded still renders below, on its
      // own row: a letter they posted and an email they sent are two
      // different things and the case should show both.
      if (!source.stored.some((d) => d.type === type)) continue;
    }

    const stored = source.stored.find((d) => d.type === type);
    if (!stored) {
      // Nothing uploaded, but a letter of this kind has been sent: the
      // engine row above is this row, and a second one beside it saying
      // "not available yet" would contradict it.
      if (filledSlots.has(type)) continue;
      rows.push({
        id: `pending-${type}`,
        label: CASE_DOCUMENT_LABELS[type],
        status: "Sent",
        date: null,
        sizeLabel: null,
        previewUrl: null,
        downloadUrl: null,
        available: false,
      });
      continue;
    }
    // For the customer, served by /api/dashboard/case-documents/[id]
    // rather than a signed storage URL: the bytes have to pass through us
    // to be watermarked while the case is still in progress. The uploaded
    // bill above keeps its signed URL — it is the customer's own
    // document — and so does every row when `signStored` is set.
    const urls = source.signStored
      ? await sign(supabase, stored.storage_url, stored.filename)
      : {
          previewUrl: `/api/dashboard/case-documents/${stored.id}`,
          downloadUrl: `/api/dashboard/case-documents/${stored.id}?download=1`,
        };
    // The corrected bill is withheld until the fee is paid no matter who
    // filed it. Staff uploading a scan of the same document does not make
    // it a different document, and this list was offering View and
    // Download on it.
    const lockedBill = type === "new_bill" && !feePaid;
    rows.push({
      id: stored.id,
      label: CASE_DOCUMENT_LABELS[type],
      sublabel: source.showFilenames ? stored.filename : null,
      status: "Sent",
      date: stored.received_on ?? stored.created_at,
      sizeLabel: formatFileSize(stored.size_bytes),
      ...urls,
      ...(lockedBill ? { previewUrl: null, downloadUrl: null, locked: true } : {}),
      available: true,
    });
  }

  return rows;
}

/**
 * Whether a document row's link points at a file rather than somewhere in
 * this app.
 *
 * Two kinds of row land in the list. The analysis is a page of this app
 * and the provider's reply is a card further down the same screen, so
 * both are followed in place -- opening those in a new tab would lose the
 * case the customer is reading. Everything else is a file, and a file
 * opens in a new tab rather than navigating the case screen away to a PDF.
 *
 * `/api/` is the subtle one: the appeal letter is served as a PDF from
 * /api/dashboard/cases/[id]/appeal-letter, so it starts with "/" like an
 * in-app route while being just as much a file as a signed storage URL.
 */
export function opensInNewTab(previewUrl: string): boolean {
  if (previewUrl.startsWith("#")) return false;
  if (previewUrl.startsWith("/api/")) return true;
  return !previewUrl.startsWith("/");
}
