import { notFound } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { type AdminCaseAnalysis } from "@/lib/adminCaseAnalysis";
import { buildNegotiationTimeline, describeNextStep } from "@/lib/negotiationTimeline";
import { caseProgress, endedEarly } from "@/lib/caseProgress";
import TextStepper from "@/components/dashboard/TextStepper";
import {
  describeProviderEngagement,
  summarizeLetterEvents,
  type LetterEvent,
} from "@/lib/letterTracking";
import { buildCaseDocumentRows, type CaseDocumentSource } from "@/lib/caseDocuments";
import CaseDocumentList from "@/components/dashboard/CaseDocumentList";
import LetterDeliveryPanel from "@/components/admin/LetterDeliveryPanel";
import { canCloseAsDisputed, canCloseForNoResponse, patientBalance, providerHasResponded } from "@/lib/negotiationStatus";
import { isTransientEngineFailure } from "@/lib/engineRetry";
import { isCaseCompleted } from "@/lib/caseStatus";
import ManualOverridePanel from "@/components/admin/ManualOverridePanel";
import HeldSettlementPanel from "@/components/admin/HeldSettlementPanel";
import CloseNoResponsePanel from "@/components/admin/CloseNoResponsePanel";
import CloseDisputedPanel from "@/components/admin/CloseDisputedPanel";
import CloseCasePanel from "@/components/admin/CloseCasePanel";
import PriceHeldBillPanel from "@/components/admin/PriceHeldBillPanel";
import AcceptSettlementPanel from "@/components/admin/AcceptSettlementPanel";
import PaperReplyPanel from "@/components/admin/PaperReplyPanel";
import CounterOfferPanel from "@/components/admin/CounterOfferPanel";
import FallbackDispatchPanel from "@/components/admin/FallbackDispatchPanel";
import CaseDocumentsPanel from "@/components/admin/CaseDocumentsPanel";
import ProviderRepliesPanel from "@/components/admin/ProviderRepliesPanel";
import { getDomainAccess, hasDomainAccess, hasFullDomainAccess } from "@/lib/domainAccess";
import AccessRestricted from "@/components/admin/AccessRestricted";
import { getNegotiation } from "@/lib/automation-engine";
import { engineLetters, providerBills, providerReplies } from "@/lib/negotiationDocuments";
import { isBackendConfigured } from "@/lib/aiStack";
import type { AutomationNegotiation } from "@/types/automation-engine";

const RISK_COLOR: Record<string, string> = {
  High: "text-red-500",
  Medium: "text-accent-600",
  Low: "text-primary-600",
};

export default async function CaseDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();

  if (!hasDomainAccess(await getDomainAccess(supabase, "client_data"))) {
    return <AccessRestricted />;
  }
  const canOverride = hasFullDomainAccess(await getDomainAccess(supabase, "negotiation"));

  const { data: caseRow } = await supabase
    .from("cases")
    .select(
      "id, status, created_at, letter_sent_at, appeal_letter_text, admin_analysis, manual_notes, override_reason, approval_chain, manual_review_status, negotiation_id, last_provider_reply_at, profiles!cases_user_id_fkey(name), bills(id, filename, storage_url, status, uploaded_at, analysis_result, provider_address)",
    )
    .eq("id", id)
    .single();

  if (!caseRow) {
    notFound();
  }

  const profile = Array.isArray(caseRow.profiles) ? caseRow.profiles[0] : caseRow.profiles;
  const bill = Array.isArray(caseRow.bills) ? caseRow.bills[0] : caseRow.bills;
  // No mock fallback. This used to fall back to MOCK_ADMIN_CASE_ANALYSIS,
  // which meant every case — and admin_analysis is null on all of them
  // until the AI workstream lands — displayed the same invented OCR
  // values, risk percentages and reply drafts against a real customer's
  // real bill, indistinguishable from findings. An empty panel is useful;
  // a fabricated one an admin might act on is not.
  const analysis = caseRow.admin_analysis as AdminCaseAnalysis | null;
  const delivered = isCaseCompleted(caseRow.status);

  // Asked for only so a held settlement can be surfaced and released. The
  // page must still render when the engine is down or not configured —
  // an admin looking at a case does not need the engine to read it.
  // Whether the engine could be asked at all, which is not the same
  // question as whether this case has a negotiation.
  //
  // This used to swallow every failure into `negotiation = null`, and a
  // null negotiation renders exactly like a case the provider has never
  // answered: no engine letters, no provider replies, every row reading
  // "not available yet". So while the engine was down -- which on the
  // free plan is a routine state, and on 2026-12-21 was most of the day --
  // the admin screen quietly asserted that letters and replies did not
  // exist, on cases where the customer's own screen was showing them.
  // Reported by Segun, 2026-12-21: "All the provider response, the follow
  // up letter on a case is not showing for the admin but showing for the
  // client."
  //
  // A 404 is a real answer and still means no negotiation. Only a shed or
  // a timeout means we could not ask -- the same split the customer's
  // Active Case screen makes, see src/app/dashboard/case/page.tsx.
  let negotiation: AutomationNegotiation | null = null;
  let engineUnreachable = false;
  if (caseRow.negotiation_id && isBackendConfigured("automation-engine")) {
    try {
      negotiation = await getNegotiation(caseRow.negotiation_id);
    } catch (err) {
      engineUnreachable = isTransientEngineFailure(err);
      console.error("Could not read the negotiation for case", id, err);
    }
  }
  const heldSettlement =
    negotiation?.status === "HELD_FOR_REVIEW" && negotiation.pending_settlement_amount !== null
      ? negotiation
      : null;

  // An offer on the table that nothing has settled. The held-settlement
  // panel covers the figure autopilot parked; this covers a figure agreed
  // some other way, which until now had no ending at all.
  const acceptable =
    negotiation &&
    providerHasResponded(negotiation.status) &&
    negotiation.settled_amount == null &&
    !isCaseCompleted(caseRow.status)
      ? negotiation
      : null;

  // A bill the engine is withholding because it could not read what it
  // asks for. Offered instead of recording a settlement, which would ask
  // the provider to send the bill they have already sent.
  const heldBill =
    negotiation && !negotiation.revised_bill_available && negotiation.messages.some((m) => m.attachments_locked)
      ? negotiation
      : null;
  // The newest is the one the engine would price. When that is the old
  // bill again there is nothing waiting for a figure, so the settlement
  // panel stays, and this one is only a way to correct the machine.
  const heldIsRepeat = Boolean(
    heldBill &&
      heldBill.messages
        .filter((m) => m.attachments_locked)
        .reduce((a, b) => (Date.parse(b.created_at) > Date.parse(a.created_at) ? b : a))
        .analysis?.repeat_bill,
  );
  const showHeldBill =
    heldBill && !(heldIsRepeat && (heldBill.settled_amount != null || isCaseCompleted(caseRow.status)));

  // A case the provider never answered. The rule lives in
  // src/lib/negotiationStatus.ts because the close route enforces the
  // same one -- a screen that offers a close the route refuses is worse
  // than no button.
  const silent =
    negotiation && canCloseForNoResponse(negotiation, caseRow.status, isCaseCompleted).closable
      ? negotiation
      : null;

  // The other ending: a provider who answered and will not move. Its rule
  // also lives in src/lib/negotiationStatus.ts, and it is the mirror of
  // the one above -- that needs silence, this needs a reply -- so the two
  // panels are never offered at the same time and an admin cannot pick
  // the wrong story for the case in front of them.
  const refusing =
    negotiation && canCloseAsDisputed(negotiation, caseRow.status, isCaseCompleted).closable
      ? negotiation
      : null;

  const replies = providerReplies(negotiation);

  const { data: caseDocuments } = await supabase
    .from("case_documents")
    .select("id, type, filename, storage_url, size_bytes, created_at, received_on")
    .eq("case_id", id)
    .order("created_at", { ascending: true });

  const { data: letterEvents } = await supabase
    .from("letter_events")
    .select("type, occurred_at")
    .eq("case_id", id);

  const events = (letterEvents ?? []) as LetterEvent[];

  // A reply reaches a case as a stored document or through the engine, and
  // most come through the engine. Looking only at the documents left this
  // screen saying "no reply yet" beside the reply itself. The case's own
  // record covers the engine being unreachable.
  const firstResponse = (caseDocuments ?? []).find((d) => d.type === "provider_response");
  const repliedAt: string | null = firstResponse
    ? (firstResponse.received_on ?? firstResponse.created_at)
    : (replies.at(-1)?.receivedAt ?? caseRow.last_provider_reply_at ?? null);

  // The one panel that can be told truthfully today: these are events
  // that actually happened, not analysis waiting on the AI service.
  const timeline = buildNegotiationTimeline({
    caseCreatedAt: caseRow.created_at,
    letterSentAt: caseRow.letter_sent_at,
    letterEvents: events,
    documents: caseDocuments ?? [],
    repliedAt,
  });
  const nextStep = describeNextStep({ letterSentAt: caseRow.letter_sent_at, entries: timeline });

  // The same five stages the customer sees on their dashboard, placed
  // where an admin was previously able to tell a case was finished only
  // by its absence from here and its presence under Completed Cases.
  const progress = caseProgress(caseRow.status);

  // The same document set the customer sees on their own case, with the
  // appeal letter made openable and the provider files served as signed
  // storage URLs rather than through the customer's watermarking route.
  const documents = await buildCaseDocumentRows(supabase, {
    bill: bill ? { filename: bill.filename, storage_url: bill.storage_url, uploaded_at: bill.uploaded_at } : null,
    appealLetterText: caseRow.appeal_letter_text,
    letterSentAt: caseRow.letter_sent_at,
    hasAnalysis: Boolean(bill?.analysis_result),
    analysisDate: caseRow.created_at,
    // The row used to carry no link at all, so an admin could see that an
    // analysis existed and had no way to open it. The admin route, not
    // the customer's: that one renders inside the customer dashboard.
    analysisUrl: bill?.id ? `/admin/cases/${id}/analysis` : null,
    stored: (caseDocuments ?? []) as CaseDocumentSource["stored"],
    signStored: true,
    showFilenames: true,
    appealLetterUrl: `/api/admin/cases/${id}/appeal-letter`,
    // Already in hand from the negotiation read above, so this costs no
    // extra call to an engine that may be asleep.
    engineLetters: engineLetters(negotiation),
    // The same replies the panel below renders, so the document list
    // stops saying "not available yet" above a panel quoting them.
    providerReplies: replies,
    providerReplyAnchor: replies.length ? "#provider-replies" : undefined,
    engineLetterUrl: (messageId) => `/api/admin/cases/${id}/engine-letter/${messageId}`,
    // Whether the corrected bill has arrived is the question this screen
    // exists to answer, and the list was answering it wrongly. It now
    // links to the file as well: the engine's completion-fee gate exists
    // to withhold the bill from the CUSTOMER, and staff were reaching it
    // through the customer's route and getting that gate, so the team
    // checking the corrected bill against the agreed figure could not
    // open it. /revised-bill/pdf below is admin-gated and goes to the
    // engine's staff route, which skips the fee.
    revisedBill: negotiation?.revised_bill_available
      ? {
          receivedAt: negotiation.revised_bill_received_at ?? null,
          hasPdf: negotiation.revised_bill_has_pdf,
        }
      : null,
    revisedBillUrl: `/api/admin/cases/${id}/revised-bill/pdf`,
    // The itemised statement, on its own row and through the admin
    // route. Staff check the provider's line items against the findings,
    // so this is the document the audit is actually done on.
    providerBills: providerBills(negotiation, { includeRepeats: true }),
    providerBillUrl: (messageId, index) =>
      `/api/admin/cases/${id}/replies/${messageId}/attachments/${index}`,
    // Staff are not the ones being charged. The fee withholds the
    // corrected bill from the CUSTOMER until they pay for it; the team
    // working the case needs the file to work the case, and reads it
    // from storage rather than through the customer's route. The row
    // still shows the real payment state below, so nobody has to guess.
    completionFeePaid: true,
  });

  const tracking = summarizeLetterEvents(events, caseRow.letter_sent_at);
  const engagement = describeProviderEngagement({ tracking, repliedAt });

  return (
    <div>
      <Link href="/admin" className="mb-4 inline-block text-sm font-medium text-primary-600 hover:text-primary-700">
        ← Back to Dashboard
      </Link>
      <h1 className="mb-6 font-serif text-3xl font-bold text-gray-900">Case Detail: #{id.slice(0, 8)}</h1>

      {/*
        Page-level rather than beside the document list: an unreachable
        engine empties the letters, the replies and the settlement panels
        alike, so marking one list would still leave the rest of the screen
        quietly understating the case.
      */}
      {engineUnreachable && (
        <div
          role="status"
          className="mb-6 rounded-2xl border border-warning/30 bg-warning/10 p-4 text-sm text-gray-800"
        >
          <p className="font-semibold">The automation engine could not be reached.</p>
          <p className="mt-1">
            Letters it sent and replies it has read are missing from this page — including any that the
            customer can already see on their own case. Nothing here means the provider has not responded.
            Reload once the engine is back.
          </p>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
        <div className="flex flex-col gap-6">
          <div className="rounded-2xl bg-white p-6 shadow-sm">
            <h2 className="mb-4 text-lg font-semibold text-gray-900">Progress</h2>
            {progress.step == null ? (
              <p className="text-sm text-danger">{progress.detail}</p>
            ) : (
              <>
                <TextStepper activeStep={progress.step} />
                <p className="mt-4 text-center text-xs text-gray-500">
                  {progress.detail}
                  {endedEarly(caseRow.status) && " It never reached a negotiation."}
                </p>
              </>
            )}
          </div>

          <div className="rounded-2xl bg-white p-6 shadow-sm">
            <h2 className="mb-4 text-lg font-semibold text-gray-900">Case Overview</h2>
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="text-xs text-gray-400">Client Name</p>
                <p className="text-sm font-medium text-gray-800">{profile?.name ?? "Unknown"}</p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Case ID</p>
                <p className="text-sm font-medium text-gray-800">#{id.slice(0, 8)}</p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Status</p>
                <p className="text-sm font-medium text-gray-800">{delivered ? "Delivered" : "In Progress"}</p>
              </div>
              <span
                className={`rounded-full px-5 py-2 text-sm font-semibold text-white ${delivered ? "bg-primary-600" : "bg-accent-500"}`}
              >
                {delivered ? "Delivered" : "Under Review"}
              </span>
            </div>
          </div>

          {/* What the scan found, side by side: both are about the bill
              itself, and both stay empty until it has been read. */}
          <div className="grid gap-6 md:grid-cols-2">
            <div className="rounded-2xl bg-white p-5 shadow-sm">
              <h3 className="mb-3 text-sm font-semibold text-gray-900">OCR Data Extraction</h3>
              {analysis?.ocrDataExtraction?.length ? (
                <div className="space-y-1 rounded-lg bg-gray-50 p-3 text-sm">
                  {analysis.ocrDataExtraction.map((f) => (
                    <div key={f.label} className="flex justify-between">
                      <span className="text-gray-500">{f.label}</span>
                      <span className="text-gray-800">{f.value}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="rounded-lg bg-gray-50 p-3 text-sm text-gray-400">
                  Nothing extracted yet — the bill has not been through OCR.
                </p>
              )}
            </div>

            <div className="rounded-2xl bg-white p-5 shadow-sm">
              <h3 className="mb-3 text-sm font-semibold text-gray-900">AI Analysis &amp; Risk Assessment</h3>
              {analysis?.riskAssessment?.length ? (
                <div className="space-y-2 text-sm">
                  {analysis.riskAssessment.map((r, i) => (
                    <div key={i} className="flex justify-between">
                      <span className={`font-semibold ${RISK_COLOR[r.level] ?? "text-gray-600"}`}>{r.level}</span>
                      <span className="text-gray-500">{r.label}</span>
                      <span className="text-gray-800">{r.value}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-gray-400">
                  No analysis yet. Risk levels appear once the bill has been scanned.
                </p>
              )}
            </div>
          </div>

          {/* Full width: a timeline is a sequence, and it reads better
              across the page than squeezed into half of it. */}
          <div className="rounded-2xl bg-white p-5 shadow-sm">
            <h3 className="mb-3 text-sm font-semibold text-gray-900">Negotiation &amp; Communication</h3>
            {timeline.length === 0 ? (
              <p className="text-sm text-gray-400">Nothing has happened on this case yet.</p>
            ) : (
              <div className="relative pl-6">
                <div className="absolute bottom-2 left-[7px] top-2 w-px bg-gray-100" />
                <div className="space-y-4">
                  {timeline.map((t, i) => (
                    <div key={i} className="relative flex items-start justify-between gap-2">
                      <span
                        className={`absolute -left-6 top-1 h-3 w-3 rounded-full border-2 border-white shadow ${
                          t.tone === "failed" ? "bg-danger" : t.tone === "waiting" ? "bg-accent-500" : "bg-primary-500"
                        }`}
                      />
                      <div>
                        <p className="text-sm font-semibold text-gray-900">{t.title}</p>
                        {t.subtitle && <p className="text-xs text-gray-400">{t.subtitle}</p>}
                      </div>
                      <span className="shrink-0 text-xs text-gray-400">
                        {new Date(t.date).toLocaleDateString("en-US", {
                          month: "short",
                          day: "numeric",
                          year: "numeric",
                        })}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {nextStep && <p className="mt-4 border-t border-gray-50 pt-3 text-xs text-gray-500">{nextStep}</p>}
          </div>

          {/* Everything the process produces, in the order it happens:
              the bill the customer uploaded, the analysis, the appeal
              letter that went to the provider, and whatever came back.
              The bill used to also sit in a card of its own above — the
              same file in two places, and the card left half a row of
              empty page beside it. */}
          <CaseDocumentList documents={documents} title="Case Documents" />

          <ProviderRepliesPanel replies={replies} />
        </div>

        <div className="flex flex-col gap-6">
          <LetterDeliveryPanel
            engagement={engagement}
            tracking={tracking}
            sentAt={caseRow.letter_sent_at}
            repliedAt={repliedAt}
            hasEvents={events.length > 0}
          />

          {heldSettlement && (
            <HeldSettlementPanel
              caseId={id}
              pendingAmount={heldSettlement.pending_settlement_amount!}
              totalBilled={heldSettlement.total_billed ?? null}
              reason={heldSettlement.held_for_review_reason}
              heldAt={heldSettlement.held_for_review_at}
              canApprove={canOverride}
            />
          )}

          {showHeldBill && (
            <PriceHeldBillPanel
              caseId={id}
              patientBalance={patientBalance(heldBill)}
              canPrice={canOverride}
              repeat={heldIsRepeat}
            />
          )}

          {acceptable && !heldSettlement && (!heldBill || heldIsRepeat) && (
            <AcceptSettlementPanel
              caseId={id}
              patientBalance={patientBalance(acceptable)}
              currentOffer={acceptable.current_offer ?? null}
              canAccept={canOverride}
            />
          )}

          {/* Available for as long as the negotiation is live: the brake
              matters most precisely when something has gone wrong, and a
              counter is how a case autopilot stopped on gets moving. */}
          {negotiation && negotiation.settled_amount == null && !isCaseCompleted(caseRow.status) && (
            <CounterOfferPanel
              caseId={id}
              patientBalance={patientBalance(negotiation)}
              currentOffer={negotiation.current_offer ?? null}
              autopilotOn={Boolean(negotiation.auto_pilot_enabled)}
              canAct={canOverride}
            />
          )}

          {/* A reply can arrive by post or fax at any point before the
              case ends, so this is offered for the whole of that window
              rather than at one stage. */}
          {negotiation && !isCaseCompleted(caseRow.status) && (
            <PaperReplyPanel caseId={id} canSubmit={canOverride} />
          )}

          {negotiation && negotiation.settled_amount == null && !isCaseCompleted(caseRow.status) && (
            <FallbackDispatchPanel
              caseId={id}
              defaultAddress={bill?.provider_address ?? null}
              canDispatch={canOverride}
            />
          )}

          {silent && (
            <CloseNoResponsePanel
              caseId={id}
              followUpsSent={Number(silent.cadence_step ?? 0)}
              lastContactAt={silent.updated_at ?? null}
              canClose={canOverride}
            />
          )}

          {refusing && (
            <CloseDisputedPanel
              caseId={id}
              negotiationStatus={refusing.status}
              lastContactAt={refusing.updated_at ?? null}
              canClose={canOverride}
              chasesSpentReason={refusing.promise_chase_exhausted_reason ?? null}
            />
          )}

          {/* Always available on a live case, unlike its two siblings.
              They appear only when the provider has behaved the right way
              -- one needs silence and spent follow-ups, the other needs a
              reply -- so a case that is ending for any other reason had
              no close at all, at any point. That is what was reported.

              It sits below both of them so the situation-specific ending
              is still the obvious one to reach for when it applies. */}
          {!isCaseCompleted(caseRow.status) && <CloseCasePanel caseId={id} canClose={canOverride} />}

          <ManualOverridePanel
            caseId={id}
            initialNotes={caseRow.manual_notes ?? ""}
            initialOverrideReason={caseRow.override_reason ?? ""}
            initialApprovalChain={caseRow.approval_chain ?? ""}
            initialDecision={caseRow.manual_review_status as "approved" | "rejected" | "escalated" | null}
            canWrite={canOverride}
          />

          <CaseDocumentsPanel caseId={id} canWrite={canOverride} />

          <div className="rounded-2xl bg-white p-5 shadow-sm">
            <h2 className="mb-3 text-sm font-semibold text-gray-900">Reply Drafts</h2>
            {!analysis?.replyDrafts?.length && (
              <p className="text-xs text-gray-400">No drafts yet — these are written by the AI service.</p>
            )}
            <div className="space-y-3">
              {(analysis?.replyDrafts ?? []).map((d, i) => (
                <div key={i} className="flex items-center justify-between gap-3 border-t border-gray-50 pt-3 first:border-0 first:pt-0">
                  <p className="text-xs text-gray-500">{d}</p>
                  <button
                    type="button"
                    disabled
                    title="Not available yet — reply drafts aren't editable until real AI-generated content exists"
                    className="shrink-0 cursor-not-allowed rounded-lg border border-gray-100 px-3 py-1 text-xs text-gray-300"
                  >
                    Edit
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
