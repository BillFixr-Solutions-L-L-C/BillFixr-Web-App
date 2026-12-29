import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { isCaseCompleted, nothingIsOwed } from "@/lib/caseStatus";
import { buildCaseDocumentRows } from "@/lib/caseDocuments";
import { loadNegotiation } from "@/lib/caseEngineLetters";
import { isSuccessFeePaid } from "@/lib/successFeePaid";
import { engineLetters, providerBills, providerReplies } from "@/lib/negotiationDocuments";
import ProviderReplyCard from "@/components/dashboard/ProviderReplyCard";
import PageHeading from "@/components/dashboard/PageHeading";
import CaseDocumentList from "@/components/dashboard/CaseDocumentList";
import { getT } from "@/lib/i18n/server";

export default async function CompletedCaseDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const t = await getT();
  const { id } = await params;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data: caseRow } = await supabase
    .from("cases")
    .select(
      "id, status, errors_detected, savings_found, appeal_letter_text, letter_sent_at, created_at, negotiation_id, bills(id, filename, storage_url, uploaded_at, analysis_result)",
    )
    .eq("id", id)
    .eq("user_id", user!.id)
    .single();

  if (!caseRow || !isCaseCompleted(caseRow.status)) {
    notFound();
  }

  const bill = caseRow.bills as unknown as
    | { id: string; filename: string; storage_url: string | null; uploaded_at: string; analysis_result: unknown }
    | null;

  const { data: stored } = await supabase
    .from("case_documents")
    .select("id, type, filename, storage_url, size_bytes, received_on, created_at")
    .eq("case_id", id);

  // One read of the negotiation, used for both the letters we sent and
  // the replies we got.
  const negotiation = await loadNegotiation(caseRow.negotiation_id);
  const replies = providerReplies(negotiation);
  // Whether this case is PAID FOR, which is not what reaching this page
  // proves. The page admits any status isCaseCompleted() accepts, and
  // that includes `resolved` -- a reduction agreed, the success fee still
  // outstanding.
  //
  // Three sources, in the order they can be trusted. The status settles
  // it for a case that is paid or that ended owing nothing; otherwise the
  // engine knows; otherwise the payment record, for a case that never
  // started a negotiation but still has documents on it.
  const settledUp =
    nothingIsOwed(caseRow.status) ||
    (negotiation ? negotiation.completion_paid : await isSuccessFeePaid(supabase, id));

  const documents = await buildCaseDocumentRows(supabase, {
    bill: bill ? { filename: bill.filename, storage_url: bill.storage_url, uploaded_at: bill.uploaded_at } : null,
    appealLetterText: caseRow.appeal_letter_text,
    letterSentAt: caseRow.letter_sent_at,
    hasAnalysis: Boolean(bill?.analysis_result),
    analysisDate: caseRow.created_at,
    stored: stored ?? [],
    // Without these three, every row but the uploaded bill rendered with
    // no View and no Download. The bill looked fine only because
    // buildCaseDocumentRows signs it internally -- everything else needs
    // somewhere to be served FROM, and this page passed nowhere.
    //
    // A completed case is a paid case, which is the whole promise made
    // when it closes: "your full documented record is on your dashboard,
    // yours to download and keep". It was not. Reported 2026-12-18.
    analysisUrl: bill?.id ? `/dashboard/documents/${bill.id}` : null,
    appealLetterUrl: `/api/dashboard/cases/${id}/appeal-letter`,
    // Signed storage URLs rather than the watermarking proxy, but only
    // once the case is actually paid for.
    //
    // This was unconditional, which made it the widest hole of the set:
    // the watermarking route could be fixed and it would change nothing
    // here, because a signed storage URL hands over the raw bytes and
    // never passes through the marker at all. On a `resolved` case --
    // reduction agreed, fee unpaid -- every document on the record was
    // downloadable, unmarked, from this page. Passing false sends them
    // back through /api/dashboard/case-documents/[id], which marks them.
    signStored: settledUp,
    // The letters the engine sent on the customer's behalf. On a closed
    // case these are most of the record -- the rebuttal, the follow-ups,
    // the acceptance -- and none of them appeared here at all.
    engineLetters: engineLetters(negotiation),
    engineLetterUrl: (messageId) => `/api/dashboard/cases/${id}/engine-letter/${messageId}`,
    // And what came back. Read on this page, below the list, rather than
    // downloaded -- it is their email, not a document they filed.
    providerReplies: replies,
    providerReplyAnchor: replies.length ? "#provider-reply" : undefined,
    // The document the whole case was for, and it was missing from the
    // "full documented record" this page promises.
    revisedBill: negotiation?.revised_bill_available
      ? {
          receivedAt: negotiation.revised_bill_received_at ?? null,
          hasPdf: negotiation.revised_bill_has_pdf,
        }
      : null,
    // The same question as the watermark above, so it is the same
    // answer: "it is on the completed screen" is not the claim "it has
    // been paid for".
    completionFeePaid: settledUp,
    revisedBillUrl: `/api/dashboard/cases/${id}/revised-bill/pdf`,
    // The provider's own copies, which were on the active case and
    // disappeared from the record the moment it completed.
    providerBills: providerBills(negotiation),
    providerBillUrl: (messageId, index) =>
      `/api/dashboard/cases/${id}/replies/${messageId}/attachments/${index}`,
  });

  const stats = [
    { label: "Bill Analyzed", value: bill?.analysis_result ? "1" : "0" },
    {
      label: "Savings Found",
      value:
        caseRow.savings_found == null
          ? "—"
          : Number(caseRow.savings_found).toLocaleString("en-US", {
              style: "currency",
              currency: "USD",
              maximumFractionDigits: 0,
            }),
    },
    { label: "Errors Detected", value: caseRow.errors_detected == null ? "—" : String(caseRow.errors_detected) },
    { label: "Appeal Generated", value: caseRow.appeal_letter_text ? "1" : "0" },
  ];

  return (
    <div>
      <Link
        href="/dashboard/completed"
        className="mb-4 inline-block text-sm font-medium text-primary-600 hover:text-primary-700"
      >
        ← Back to completed cases
      </Link>
      <PageHeading title={t("completed.title")} />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {stats.map((s) => (
          <div key={s.label} className="rounded-2xl bg-white p-5 shadow-sm">
            <p className="text-xs font-medium uppercase tracking-wide text-gray-400">{s.label}</p>
            <p className="mt-2 text-2xl font-bold text-gray-900">{s.value}</p>
          </div>
        ))}
      </div>

      <ProviderReplyCard
        replies={replies}
        heading="Your provider's reply"
        note="This is what your provider sent us, exactly as they wrote it."
      />

      <CaseDocumentList documents={documents} />
    </div>
  );
}
