import { describe, expect, it, vi } from "vitest";
import {
  buildCaseDocumentRows,
  dependsOnEngine,
  formatFileSize,
  isCaseDocumentType,
  opensInNewTab,
} from "./caseDocuments";
import type { SupabaseClient } from "@supabase/supabase-js";

function supabaseWithSignedUrls(): SupabaseClient {
  return {
    storage: {
      from: () => ({
        createSignedUrl: vi.fn(async (path: string, _ttl: number, opts?: { download?: string }) => ({
          data: { signedUrl: `https://signed/${path}${opts?.download ? "?dl" : ""}` },
        })),
      }),
    },
  } as unknown as SupabaseClient;
}

const BASE = {
  bill: { filename: "bill.pdf", storage_url: "u/bill.pdf", uploaded_at: "2026-07-14T00:00:00Z" },
  appealLetterText: "Dear Billing,",
  letterSentAt: "2026-07-20T00:00:00Z",
  hasAnalysis: true,
  analysisDate: "2026-07-15T00:00:00Z",
  stored: [],
};

describe("isCaseDocumentType", () => {
  it("accepts only the four provider document types", () => {
    expect(isCaseDocumentType("new_bill")).toBe(true);
    expect(isCaseDocumentType("follow_up_letter")).toBe(true);
    expect(isCaseDocumentType("original_bill")).toBe(false);
    expect(isCaseDocumentType(7)).toBe(false);
  });
});

describe("formatFileSize", () => {
  it("formats bytes, kb and mb, and returns null when unknown", () => {
    expect(formatFileSize(512)).toBe("512b");
    expect(formatFileSize(210_000)).toBe("205kb");
    expect(formatFileSize(2_500_000)).toBe("2.4mb");
    expect(formatFileSize(null)).toBeNull();
    expect(formatFileSize(0)).toBeNull();
  });
});

describe("buildCaseDocumentRows", () => {
  it("lists every row from the design, in order", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), BASE);
    // Chronological: the analysis produces the letter, the provider
    // responds to it, and the corrected bill arrives last.
    expect(rows.map((r) => r.label)).toEqual([
      "Original Bill",
      "Analysis Generated",
      "Appeal Letter",
      "Provider Responses",
      "Acknowledgement Letter",
      "Follow Up Letter",
      // Ours, sent once the provider accepts -- distinct from the
      // "Acknowledgement Letter" above, which is theirs to us.
      "Acknowledgement Sent",
      "New Bill",
    ]);
  });

  it("marks documents that don't exist yet as unavailable with no link", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), BASE);
    const newBill = rows.find((r) => r.label === "New Bill")!;
    expect(newBill.available).toBe(false);
    expect(newBill.previewUrl).toBeNull();
    expect(newBill.date).toBeNull();
  });

  it("serves uploaded provider documents through our own route, so they can be watermarked", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      stored: [
        {
          id: "doc-1",
          type: "provider_response",
          filename: "response.pdf",
          storage_url: "u/case-documents/c1/response.pdf",
          size_bytes: 210_000,
          received_on: "2026-08-02",
          created_at: "2026-08-03T00:00:00Z",
        },
      ],
    });
    const row = rows.find((r) => r.label === "Provider Responses")!;
    expect(row.available).toBe(true);
    // Not a signed storage URL any more: the bytes have to pass through
    // us to carry a watermark while the case is in progress.
    expect(row.previewUrl).toBe("/api/dashboard/case-documents/doc-1");
    expect(row.downloadUrl).toBe("/api/dashboard/case-documents/doc-1?download=1");
    expect(row.sizeLabel).toBe("205kb");
    expect(row.date).toBe("2026-08-02");
  });

  it("marks the appeal letter and analysis unavailable when the case has neither", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      appealLetterText: null,
      hasAnalysis: false,
    });
    expect(rows.find((r) => r.label === "Appeal Letter")!.available).toBe(false);
    expect(rows.find((r) => r.label === "Analysis Generated")!.available).toBe(false);
  });

  it("omits the bill row entirely when the case has no bill", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, bill: null });
    expect(rows.some((r) => r.label === "bill.pdf")).toBe(false);
    expect(rows[0].label).toBe("Analysis Generated");
  });
});

describe("the analysis row", () => {
  it("carries no date until an analysis exists", async () => {
    // The caller passes the case's creation date, which is not when an
    // analysis was generated. Shown beside "Not available yet" it read
    // as a thing that had already happened.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, hasAnalysis: false });
    const analysis = rows.find((r) => r.id === "analysis")!;
    expect(analysis.available).toBe(false);
    expect(analysis.date).toBeNull();
  });

  it("still dates it once there is one", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), BASE);
    const analysis = rows.find((r) => r.id === "analysis")!;
    expect(analysis.available).toBe(true);
    expect(analysis.date).toBe(BASE.analysisDate);
  });
});

describe("the original bill row", () => {
  it("is named for what it is, with the filename kept underneath", async () => {
    // It used to be labelled with the raw filename, so beside "Appeal
    // Letter" and "Provider Responses" it read as a stray upload rather
    // than the bill the whole case is about. Removing the separate
    // "Original Bill" card left nothing else naming it.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), BASE);
    const bill = rows.find((r) => r.id === "original-bill")!;
    expect(bill.label).toBe("Original Bill");
    expect(bill.sublabel).toBe("bill.pdf");
  });

  it("names the bill for the customer too, not only for staff", async () => {
    // showFilenames is a staff setting; the bill's own name is not.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, showFilenames: false });
    const bill = rows.find((r) => r.id === "original-bill")!;
    expect(bill.label).toBe("Original Bill");
    expect(bill.sublabel).toBe("bill.pdf");
  });

  it("is openable and downloadable", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), BASE);
    const bill = rows.find((r) => r.id === "original-bill")!;
    expect(bill.available).toBe(true);
    expect(bill.previewUrl).toBe("https://signed/u/bill.pdf");
    expect(bill.downloadUrl).toBe("https://signed/u/bill.pdf?dl");
  });

  it("is still listed, but not available, when the file is missing", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      bill: { ...BASE.bill, storage_url: null },
    });
    const bill = rows.find((r) => r.id === "original-bill")!;
    expect(bill.label).toBe("Original Bill");
    expect(bill.available).toBe(false);
  });
});

describe("buildCaseDocumentRows for staff", () => {
  const STORED = {
    id: "doc-1",
    type: "provider_response",
    filename: "response.pdf",
    storage_url: "u/case-documents/c1/response.pdf",
    size_bytes: 2048,
    received_on: null,
    created_at: "2026-07-25T00:00:00Z",
  };

  it("signs stored documents instead of routing them through the customer's watermarker", async () => {
    // The customer's route stamps anything taken before the case is paid
    // for. Staff reading the file they were sent must not get that mark.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      stored: [STORED],
      signStored: true,
    });
    const row = rows.find((r) => r.id === "doc-1")!;
    expect(row.previewUrl).toBe(`https://signed/${STORED.storage_url}`);
    expect(row.downloadUrl).toBe(`https://signed/${STORED.storage_url}?dl`);
  });

  it("still uses the watermarking route for the customer", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, stored: [STORED] });
    const row = rows.find((r) => r.id === "doc-1")!;
    expect(row.previewUrl).toBe("/api/dashboard/case-documents/doc-1");
  });

  it("makes the appeal letter openable when given somewhere to serve it from", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      appealLetterUrl: "/api/admin/cases/c1/appeal-letter",
    });
    const row = rows.find((r) => r.id === "appeal-letter")!;
    expect(row.previewUrl).toBe("/api/admin/cases/c1/appeal-letter");
    expect(row.downloadUrl).toBe("/api/admin/cases/c1/appeal-letter?download=1");
  });

  it("links the analysis when given somewhere to read it", async () => {
    // My Documents stopped listing the analysis on 2026-11-13 -- it
    // lists the customer's own uploads now -- so this row is how it is
    // reached from the case it belongs to.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      analysisUrl: "/dashboard/documents/bill-1",
    });
    const row = rows.find((r) => r.id === "analysis")!;
    expect(row.previewUrl).toBe("/dashboard/documents/bill-1");
    // It is a page, not a file: there is nothing to download.
    expect(row.downloadUrl).toBeNull();
  });

  it("does not link an analysis that does not exist yet", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      hasAnalysis: false,
      analysisUrl: "/dashboard/documents/bill-1",
    });
    const row = rows.find((r) => r.id === "analysis")!;
    expect(row.available).toBe(false);
    expect(row.previewUrl).toBeNull();
  });

  it("does not link an appeal letter that has not been written", async () => {
    // A link here would open a 404 and read as a missing file rather than
    // a letter that does not exist yet.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      appealLetterText: null,
      appealLetterUrl: "/api/admin/cases/c1/appeal-letter",
    });
    const row = rows.find((r) => r.id === "appeal-letter")!;
    expect(row.available).toBe(false);
    expect(row.previewUrl).toBeNull();
    expect(row.downloadUrl).toBeNull();
  });

  it("shows the real filename to staff and not to the customer", async () => {
    const forStaff = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      stored: [STORED],
      signStored: true,
      showFilenames: true,
    });
    expect(forStaff.find((r) => r.id === "doc-1")!.sublabel).toBe("response.pdf");

    const forCustomer = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, stored: [STORED] });
    expect(forCustomer.find((r) => r.id === "doc-1")!.sublabel).toBeNull();
  });
});

// Which rows open in a new tab.
//
// The appeal letter is served as a PDF from an /api/ path, so it starts
// with "/" like an in-app route while being just as much a file as a
// signed storage URL. Routed through <Link> it navigated the case screen
// itself away to a PDF.
describe("where a document link goes", () => {
  it("opens a stored file in a new tab", () => {
    expect(opensInNewTab("https://storage.example.com/signed/bill.pdf")).toBe(true);
  });

  it("opens the appeal letter in a new tab, although its path is local", () => {
    expect(opensInNewTab("/api/dashboard/cases/case-1/appeal-letter")).toBe(true);
  });

  it("follows the analysis in place, because it is a page of this app", () => {
    expect(opensInNewTab("/dashboard/documents/bill-1?from=case")).toBe(false);
  });

  it("follows an anchor in place, because it is further down this screen", () => {
    expect(opensInNewTab("#provider-reply")).toBe(false);
  });
});

describe("buildCaseDocumentRows — the appeal letter is only real once it is sent", () => {
  it("leaves the row unavailable while the letter is still a draft", async () => {
    // The row was keyed off the text alone, so it rendered enabled and
    // clickable from the moment the AI drafted a letter -- before the
    // customer had re-scanned or pressed Proceed, and before any provider
    // had seen a word of it. The letter is also editable up to that
    // point, so what the row offered was a version that was never the one
    // posted. Reported 2026-12-18.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      letterSentAt: null,
      appealLetterUrl: "/api/dashboard/cases/c1/appeal-letter",
    });
    const row = rows.find((r) => r.id === "appeal-letter")!;
    expect(row.available).toBe(false);
    expect(row.previewUrl).toBeNull();
    expect(row.downloadUrl).toBeNull();
  });

  it("opens once it has been sent", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      appealLetterUrl: "/api/dashboard/cases/c1/appeal-letter",
    });
    const row = rows.find((r) => r.id === "appeal-letter")!;
    expect(row.available).toBe(true);
    expect(row.previewUrl).toBe("/api/dashboard/cases/c1/appeal-letter");
  });

  it("stays unavailable when there is no draft at all, sent date or not", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      appealLetterText: null,
    });
    expect(rows.find((r) => r.id === "appeal-letter")!.available).toBe(false);
  });
});

describe("buildCaseDocumentRows — letters the engine has already sent", () => {
  const rebuttal = {
    id: "msg-1",
    label: "Follow Up Letter",
    slot: "follow_up_letter" as const,
    event: "DISPUTE_REBUTTAL",
    subject: "RE: Account #A-1",
    sentAt: "2026-12-01T00:00:00Z",
  };

  it("shows a sent letter as available instead of a greyed-out placeholder", async () => {
    // The case told the customer "we have asked for the itemized bill and
    // the documentation for each disputed item" while the Follow Up
    // Letter row beside that sentence read "not available yet", because
    // `stored` was the only place this function looked and the letter is
    // a message in the engine, not a file anyone uploaded.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      engineLetters: [rebuttal],
      engineLetterUrl: (messageId) => `/api/dashboard/cases/c1/engine-letter/${messageId}`,
    });
    const row = rows.find((r) => r.id === "engine-msg-1")!;
    expect(row.label).toBe("Follow Up Letter");
    expect(row.available).toBe(true);
    expect(row.date).toBe("2026-12-01T00:00:00Z");
    expect(row.previewUrl).toBe("/api/dashboard/cases/c1/engine-letter/msg-1");
    expect(row.downloadUrl).toBe("/api/dashboard/cases/c1/engine-letter/msg-1?download=1");
    // And the placeholder it stands for is gone, rather than sitting
    // beside it contradicting it.
    expect(rows.some((r) => r.id === "pending-follow_up_letter")).toBe(false);
  });

  it("keeps the placeholder for a type no letter has filled", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      engineLetters: [rebuttal],
    });
    expect(rows.some((r) => r.id === "pending-acknowledgement_sent")).toBe(true);
    expect(rows.some((r) => r.id === "pending-new_bill")).toBe(true);
  });

  it("still says the letter was sent when the caller can't serve it", async () => {
    // A screen with no route for engine letters should not claim the
    // letter does not exist -- it went out either way.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      engineLetters: [rebuttal],
    });
    const row = rows.find((r) => r.id === "engine-msg-1")!;
    expect(row.available).toBe(true);
    expect(row.previewUrl).toBeNull();
    expect(row.downloadUrl).toBeNull();
  });

  it("puts every letter we sent above the corrected bill", async () => {
    // The revised bill is the last thing to arrive, so a letter dated
    // before it must not render underneath it.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      engineLetters: [rebuttal],
    });
    const letterAt = rows.findIndex((r) => r.id === "engine-msg-1");
    const billAt = rows.findIndex((r) => r.id === "pending-new_bill");
    const replyAt = rows.findIndex((r) => r.id === "pending-provider_response");
    expect(letterAt).toBeGreaterThan(-1);
    expect(letterAt).toBeLessThan(billAt);
    // And below the provider's reply, which is what we are replying to.
    expect(letterAt).toBeGreaterThan(replyAt);
  });

  it("shows the subject underneath only where filenames are shown", async () => {
    const forStaff = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      engineLetters: [rebuttal],
      showFilenames: true,
    });
    expect(forStaff.find((r) => r.id === "engine-msg-1")!.sublabel).toBe("RE: Account #A-1");

    const forCustomer = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      engineLetters: [rebuttal],
    });
    expect(forCustomer.find((r) => r.id === "engine-msg-1")!.sublabel).toBeNull();
  });

  it("changes nothing when the engine has sent no letters", async () => {
    const without = await buildCaseDocumentRows(supabaseWithSignedUrls(), BASE);
    const empty = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, engineLetters: [] });
    expect(empty).toEqual(without);
    expect(without.some((r) => r.id === "pending-follow_up_letter")).toBe(true);
  });
});


describe("buildCaseDocumentRows — the provider's reply is a document too", () => {
  const reply = {
    id: "msg-reply-1",
    from: "billing@example.org",
    subject: "RE: Formal Billing Dispute",
    body: "We do not agree that the amount is as large as stated.",
    receivedAt: "2026-12-10T12:00:00Z",
    category: "DISPUTE_REJECTED",
    recommendedAction: "Ask for the itemized bill.",
  };
  const older = { ...reply, id: "msg-reply-0", receivedAt: "2026-12-02T12:00:00Z" };

  it("fills the row from a reply the engine read, with nothing uploaded", async () => {
    // A completed case told the customer their provider never answered,
    // on a case that only ended BECAUSE they answered -- the row keyed
    // off uploaded files and a reply arrives as email (2026-12-18).
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      providerReplies: [reply],
      providerReplyAnchor: "#provider-reply",
    });
    const row = rows.find((r) => r.id === "provider-replies")!;
    expect(row.label).toBe("Provider Responses");
    expect(row.status).toBe("Received");
    expect(row.available).toBe(true);
    expect(row.date).toBe("2026-12-10T12:00:00Z");
    expect(row.previewUrl).toBe("#provider-reply");
    expect(rows.some((r) => r.id === "pending-provider_response")).toBe(false);
  });

  it("dates the row by the newest reply, not the first", async () => {
    // providerReplies() returns newest first, and what this row dates is
    // when we last heard from them.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      providerReplies: [reply, older],
    });
    expect(rows.find((r) => r.id === "provider-replies")!.date).toBe("2026-12-10T12:00:00Z");
  });

  it("says Received even where the page renders no replies to link to", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, providerReplies: [reply] });
    const row = rows.find((r) => r.id === "provider-replies")!;
    expect(row.available).toBe(true);
    expect(row.previewUrl).toBeNull();
  });

  it("keeps an uploaded provider document as its own row beside the email", async () => {
    // A letter they posted and an email they sent are two different
    // things; a case that had both should show both.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      providerReplies: [reply],
      stored: [
        {
          id: "doc-1",
          type: "provider_response",
          filename: "letter.pdf",
          storage_url: "u/letter.pdf",
          size_bytes: 2048,
          received_on: "2026-12-11T00:00:00Z",
          created_at: "2026-12-11T00:00:00Z",
        },
      ],
    });
    expect(rows.some((r) => r.id === "provider-replies")).toBe(true);
    expect(rows.some((r) => r.id === "doc-1")).toBe(true);
  });

  it("leaves the placeholder alone when nothing has come back", async () => {
    const none = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, providerReplies: [] });
    expect(none.some((r) => r.id === "pending-provider_response")).toBe(true);
    expect(none.some((r) => r.id === "provider-replies")).toBe(false);
    expect(none).toEqual(await buildCaseDocumentRows(supabaseWithSignedUrls(), BASE));
  });

  it("shows the subject underneath only where filenames are shown", async () => {
    const staff = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      providerReplies: [reply],
      showFilenames: true,
    });
    expect(staff.find((r) => r.id === "provider-replies")!.sublabel).toBe("RE: Formal Billing Dispute");
    const customer = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, providerReplies: [reply] });
    expect(customer.find((r) => r.id === "provider-replies")!.sublabel).toBeNull();
  });
});

describe("dependsOnEngine", () => {
  const row = (over: Partial<Awaited<ReturnType<typeof buildCaseDocumentRows>>[number]>) => ({
    id: "x",
    label: "X",
    status: "Sent" as const,
    date: null,
    sizeLabel: null,
    previewUrl: null,
    downloadUrl: null,
    available: false,
    ...over,
  });

  it("covers the greyed-out rows the engine alone can fill", () => {
    expect(dependsOnEngine(row({ id: "pending-provider_response" }))).toBe(true);
    expect(dependsOnEngine(row({ id: "pending-follow_up_letter" }))).toBe(true);
    expect(dependsOnEngine(row({ id: "pending-new_bill" }))).toBe(true);
  });

  it("leaves out rows the case record answers for", () => {
    // Whether a bill was uploaded, an analysis run or the appeal letter
    // sent is all on the case itself, so an unreachable engine says
    // nothing about them and they must keep their ordinary wording.
    expect(dependsOnEngine(row({ id: "analysis" }))).toBe(false);
    expect(dependsOnEngine(row({ id: "appeal-letter" }))).toBe(false);
    expect(dependsOnEngine(row({ id: "original-bill" }))).toBe(false);
  });

  it("leaves out a row that is already filled", () => {
    // A row with something in it is a fact we hold, whatever the engine
    // is doing -- marking it unknown would withdraw a true statement.
    expect(dependsOnEngine(row({ id: "pending-new_bill", available: true }))).toBe(false);
    expect(dependsOnEngine(row({ id: "engine-msg-1", available: true }))).toBe(false);
  });
});

describe("buildCaseDocumentRows — the corrected bill the engine is holding", () => {
  // Reported 2026-12-21: "Hospital sent the new bill but it wasn't
  // uploaded to the client profile." Nobody uploads it -- the hospital
  // emails it and the engine reads it out of its own inbox -- so the row
  // looked only at `stored` and stayed greyed out forever.
  const arrived = { receivedAt: "2026-12-19T09:00:00Z", hasPdf: true };

  it("lists the bill as received instead of as not available yet", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      revisedBill: arrived,
      completionFeePaid: true,
      revisedBillUrl: "/api/dashboard/cases/c1/revised-bill/pdf",
    });
    const row = rows.find((r) => r.label === "New Bill");
    expect(row?.available).toBe(true);
    expect(row?.status).toBe("Received");
    expect(row?.date).toBe("2026-12-19T09:00:00Z");
    // and no second row beside it contradicting the first
    expect(rows.filter((r) => r.label === "New Bill")).toHaveLength(1);
    expect(rows.some((r) => r.id === "pending-new_bill")).toBe(false);
  });

  it("is openable and downloadable once the fee is paid", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      revisedBill: arrived,
      completionFeePaid: true,
      revisedBillUrl: "/api/dashboard/cases/c1/revised-bill/pdf",
    });
    const row = rows.find((r) => r.label === "New Bill");
    expect(row?.previewUrl).toBe("/api/dashboard/cases/c1/revised-bill/pdf");
    expect(row?.downloadUrl).toBe("/api/dashboard/cases/c1/revised-bill/pdf?download=1");
    expect(row?.locked).toBe(false);
  });

  it("says it has arrived, but offers no link, until the fee is paid", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      revisedBill: arrived,
      completionFeePaid: false,
      revisedBillUrl: "/api/dashboard/cases/c1/revised-bill/pdf",
    });
    const row = rows.find((r) => r.label === "New Bill");
    // Both halves matter. Whether the provider has answered is not a
    // question the customer should have to pay to have answered
    // truthfully, and a link that answers 402 reads as a broken
    // document rather than a withheld one.
    expect(row?.available).toBe(true);
    expect(row?.locked).toBe(true);
    expect(row?.previewUrl).toBeNull();
    expect(row?.downloadUrl).toBeNull();
  });

  it("links a bill the hospital emailed as text, with no PDF attached", async () => {
    // This row used to require hasPdf, and plenty of billing offices put
    // the corrected statement in the body of an email. The customer had
    // paid the success fee and got "New Bill / Received" above two dead
    // buttons (reported 2026-12-23). The route renders that text, so a
    // bill that is available at all has something to serve.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      revisedBill: { ...arrived, hasPdf: false },
      completionFeePaid: true,
      revisedBillUrl: "/api/dashboard/cases/c1/revised-bill/pdf",
    });
    const row = rows.find((r) => r.id === "revised-bill");
    expect(row?.available).toBe(true);
    expect(row?.locked).toBe(false);
    expect(row?.previewUrl).toBe("/api/dashboard/cases/c1/revised-bill/pdf");
    expect(row?.downloadUrl).toBe("/api/dashboard/cases/c1/revised-bill/pdf?download=1");
  });

  it("still withholds the emailed bill until the fee is paid", async () => {
    // Dropping the hasPdf condition must not drop the fee condition with
    // it: a text-only bill is the same document and the same paywall.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      revisedBill: { ...arrived, hasPdf: false },
      completionFeePaid: false,
      revisedBillUrl: "/api/dashboard/cases/c1/revised-bill/pdf",
    });
    const row = rows.find((r) => r.id === "revised-bill");
    expect(row?.locked).toBe(true);
    expect(row?.previewUrl).toBeNull();
    expect(row?.downloadUrl).toBeNull();
  });

  it("still says it arrived when the caller has nowhere to serve it from", async () => {
    // A caller that passes no URL still reports the bill as received
    // rather than dropping the row.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      revisedBill: arrived,
      completionFeePaid: true,
    });
    const row = rows.find((r) => r.label === "New Bill");
    expect(row?.available).toBe(true);
    expect(row?.previewUrl).toBeNull();
  });

  it("links the bill for staff, who are not the ones being charged", async () => {
    // The admin screen passes completionFeePaid: true and its own
    // admin-gated URL. Before that it passed no URL, so the one screen
    // whose job is to check the corrected bill showed a Received row
    // with nothing to open.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      revisedBill: arrived,
      completionFeePaid: true,
      revisedBillUrl: "/api/admin/cases/c1/revised-bill/pdf",
    });
    const row = rows.find((r) => r.id === "revised-bill");
    expect(row?.locked).toBe(false);
    expect(row?.previewUrl).toBe("/api/admin/cases/c1/revised-bill/pdf");
    expect(row?.downloadUrl).toBe("/api/admin/cases/c1/revised-bill/pdf?download=1");
  });

  it("leaves the date empty rather than inventing one", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      revisedBill: { ...arrived, receivedAt: null },
      completionFeePaid: true,
    });
    expect(rows.find((r) => r.label === "New Bill")?.date).toBeNull();
  });

  it("shows both an emailed bill and one staff uploaded by hand", async () => {
    // Two different events. A scan someone filed is not the email the
    // provider sent, and the case should show both.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      revisedBill: arrived,
      completionFeePaid: true,
      stored: [
        {
          id: "d9",
          type: "new_bill",
          filename: "corrected.pdf",
          storage_url: "u/corrected.pdf",
          size_bytes: 2048,
          received_on: "2026-12-20T00:00:00Z",
          created_at: "2026-12-20T00:00:00Z",
        },
      ],
    });
    const billRows = rows.filter((r) => r.label === "New Bill");
    expect(billRows).toHaveLength(2);
    expect(billRows.map((r) => r.id)).toEqual(["revised-bill", "d9"]);
  });

  it("keeps the greyed-out placeholder when no bill has arrived at all", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, revisedBill: null });
    const row = rows.find((r) => r.id === "pending-new_bill");
    expect(row?.available).toBe(false);
    // and it is still an engine-dependent row, so an unreachable engine
    // retracts the claim rather than repeating it
    expect(dependsOnEngine(row!)).toBe(true);
  });
});

describe("buildCaseDocumentRows — the corrected bill is what the fee buys", () => {
  // The lock has to follow the document, not the route it arrived by.
  // Staff uploading a scan of the corrected bill does not make it a
  // different document, and this list was offering View and Download on
  // that copy with no fee check anywhere behind it.
  const storedBill = [
    {
      id: "d9",
      type: "new_bill",
      filename: "corrected.pdf",
      storage_url: "u/corrected.pdf",
      size_bytes: 2048,
      received_on: "2026-12-20T00:00:00Z",
      created_at: "2026-12-20T00:00:00Z",
    },
  ];

  it("offers no link on an uploaded corrected bill until the fee is paid", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      stored: storedBill,
      completionFeePaid: false,
    });
    const row = rows.find((r) => r.id === "d9");
    expect(row?.available).toBe(true);
    expect(row?.locked).toBe(true);
    expect(row?.previewUrl).toBeNull();
    expect(row?.downloadUrl).toBeNull();
  });

  it("serves it once the fee is paid", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      stored: storedBill,
      completionFeePaid: true,
    });
    const row = rows.find((r) => r.id === "d9");
    expect(row?.locked).toBeUndefined();
    expect(row?.previewUrl).toBe("/api/dashboard/case-documents/d9");
    expect(row?.downloadUrl).toBe("/api/dashboard/case-documents/d9?download=1");
  });

  it("locks it when the caller never established whether the fee was paid", async () => {
    // The safe direction for a default. A caller that has forgotten to
    // work out the payment state withholds a document it could have
    // shown, rather than giving away the one the business runs on.
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), { ...BASE, stored: storedBill });
    expect(rows.find((r) => r.id === "d9")?.locked).toBe(true);
  });

  it("locks it even on a signed-storage caller, which is how staff read it", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      stored: storedBill,
      signStored: true,
      completionFeePaid: false,
    });
    expect(rows.find((r) => r.id === "d9")?.previewUrl).toBeNull();
  });

  it("locks nothing else on the case", async () => {
    const rows = await buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      completionFeePaid: false,
      stored: [{ ...storedBill[0], id: "d8", type: "provider_response" }],
    });
    const row = rows.find((r) => r.id === "d8");
    expect(row?.locked).toBeUndefined();
    expect(row?.previewUrl).toBe("/api/dashboard/case-documents/d8");
    // and the bill the customer uploaded themselves is never locked --
    // it is their own document and they already have it
    expect(rows.find((r) => r.id === "original-bill")?.previewUrl).toBeTruthy();
  });
});
describe("the itemised bill the provider sent", () => {
  const BILL = {
    messageId: "in-1",
    index: 0,
    filename: "statement.pdf",
    mediaType: "application/pdf",
    size: 4096,
    receivedAt: "2026-12-23T18:30:00Z",
  };

  async function rowsWith(extra: Record<string, unknown> = {}) {
    return buildCaseDocumentRows(supabaseWithSignedUrls(), {
      ...BASE,
      providerBills: [BILL],
      providerBillUrl: (m: string, i: number) => `/api/dashboard/cases/c1/replies/${m}/attachments/${i}`,
      ...extra,
    } as Parameters<typeof buildCaseDocumentRows>[1]);
  }

  it("gives it a row of its own, available and dated", async () => {
    const rows = await rowsWith();
    const row = rows.find((r) => r.label === "Itemised Bill");
    expect(row).toBeDefined();
    expect(row!.available).toBe(true);
    expect(row!.status).toBe("Received");
    expect(row!.date).toBe("2026-12-23T18:30:00Z");
    expect(row!.sizeLabel).toBe("4kb");
  });

  it("links it to the reply it arrived on", async () => {
    const rows = await rowsWith();
    const row = rows.find((r) => r.label === "Itemised Bill")!;
    expect(row.previewUrl).toBe("/api/dashboard/cases/c1/replies/in-1/attachments/0");
    expect(row.downloadUrl).toBe("/api/dashboard/cases/c1/replies/in-1/attachments/0?download=1");
  });

  it("never locks it behind the completion fee", async () => {
    // The fee is a share of the REDUCTION. This document carries no
    // reduction -- it is the statement our own dispute letter demanded --
    // so withholding it until the customer paid a share of a saving
    // nobody has made would be the 2026-12-21 fault over again.
    const rows = await rowsWith({ completionFeePaid: false });
    const row = rows.find((r) => r.label === "Itemised Bill")!;
    expect(row.locked).toBeFalsy();
    expect(row.previewUrl).not.toBeNull();
  });

  it("does not fill the New Bill row, which still means the corrected bill", async () => {
    // The distinction this whole change rests on. A provider sending the
    // line-by-line statement has agreed to nothing; reporting it as the
    // new bill would claim a reduction that does not exist.
    const rows = await rowsWith();
    const newBill = rows.find((r) => r.label === "New Bill")!;
    expect(newBill.available).toBe(false);
    expect(rows.some((r) => r.label === "Itemised Bill")).toBe(true);
  });

  it("sits above the corrected bill, the order they arrive in", async () => {
    const rows = await rowsWith({
      revisedBill: { receivedAt: "2026-12-24T00:00:00Z", hasPdf: true },
      revisedBillUrl: "/api/dashboard/cases/c1/revised-bill/pdf",
      completionFeePaid: true,
    });
    const labels = rows.map((r) => r.label);
    expect(labels.indexOf("Itemised Bill")).toBeLessThan(labels.indexOf("New Bill"));
  });

  it("shows both documents on a case that has both", async () => {
    const rows = await rowsWith({
      revisedBill: { receivedAt: "2026-12-24T00:00:00Z", hasPdf: true },
      revisedBillUrl: "/api/dashboard/cases/c1/revised-bill/pdf",
      completionFeePaid: false,
    });
    const itemised = rows.find((r) => r.label === "Itemised Bill")!;
    const corrected = rows.find((r) => r.label === "New Bill")!;
    // One free, one paid for, on the same case at the same time.
    expect(itemised.locked).toBeFalsy();
    expect(corrected.locked).toBe(true);
  });

  it("gives every page its own row", async () => {
    const rows = await rowsWith({
      providerBills: [BILL, { ...BILL, index: 1, filename: "page-2.png", size: null }],
    });
    const itemised = rows.filter((r) => r.label === "Itemised Bill");
    expect(itemised).toHaveLength(2);
    expect(new Set(itemised.map((r) => r.id)).size).toBe(2);
    expect(itemised[1].sizeLabel).toBeNull();
  });

  it("renders without links rather than pointing at a 404 when the caller has no route", async () => {
    const rows = await rowsWith({ providerBillUrl: undefined });
    const row = rows.find((r) => r.label === "Itemised Bill")!;
    expect(row.available).toBe(true);
    expect(row.previewUrl).toBeNull();
    expect(row.downloadUrl).toBeNull();
  });

  it("shows the filename only where filenames are shown", async () => {
    const customer = await rowsWith();
    expect(customer.find((r) => r.label === "Itemised Bill")!.sublabel).toBeNull();
    const staff = await rowsWith({ showFilenames: true });
    expect(staff.find((r) => r.label === "Itemised Bill")!.sublabel).toBe("statement.pdf");
  });

  it("adds no row to a case where the provider sent no statement", async () => {
    const rows = await rowsWith({ providerBills: [] });
    expect(rows.some((r) => r.label === "Itemised Bill")).toBe(false);
    const none = await rowsWith({ providerBills: undefined });
    expect(none.some((r) => r.label === "Itemised Bill")).toBe(false);
  });

  // Reported 2026-12-29: a photographed corrected bill opened from this
  // row, unpaid, while "New Bill" said it had not arrived.
  it("shows a withheld bill as one locked New Bill, with nothing to open", async () => {
    const rows = await rowsWith({
      providerBills: [
        { ...BILL, locked: true },
        { ...BILL, index: 1, locked: true },
      ],
    });
    expect(rows.some((r) => r.label === "Itemised Bill")).toBe(false);
    const newBills = rows.filter((r) => r.label === "New Bill");
    expect(newBills).toHaveLength(1);
    expect(newBills[0]).toMatchObject({
      available: true,
      locked: true,
      awaitingPrice: true,
      previewUrl: null,
      downloadUrl: null,
    });
  });

  it("gives its pages to the team and to a customer who has paid", async () => {
    const rows = await rowsWith({ completionFeePaid: true, providerBills: [{ ...BILL, locked: true }] });
    expect(rows.find((r) => r.label === "Itemised Bill")!.previewUrl).not.toBeNull();
  });
});
