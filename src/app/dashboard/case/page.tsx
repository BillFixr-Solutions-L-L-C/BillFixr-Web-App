"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import PageHeading from "@/components/dashboard/PageHeading";
import PaymentForm from "@/components/dashboard/PaymentForm";
import DocumentViewer from "@/components/dashboard/DocumentViewer";
import BillPreview from "@/components/dashboard/BillPreview";
import WatermarkOverlay from "@/components/dashboard/WatermarkOverlay";
import { createClient } from "@/lib/supabase/client";
import { pollPaymentStatus } from "@/lib/pollPaymentStatus";
import { getBillDocuments, type BillDocument } from "@/lib/billDocuments";
import { buildCaseDocumentRows, dependsOnEngine, opensInNewTab, type CaseDocumentRow } from "@/lib/caseDocuments";
import { nothingIsOwed } from "@/lib/caseStatus";
import { summarizeLetterEvents, describeLetterDelivery, type LetterEvent } from "@/lib/letterTracking";
import { stripQuotedTail } from "@/lib/quotedEmail";
import { COMPLETED_STATUSES } from "@/lib/caseStatus";
import { agreedSavings, clientNotices, describeNegotiationStatus, patientBalance, providerHasResponded } from "@/lib/negotiationStatus";
import {
  counterTo,
  engineLetters,
  isRepeatBill,
  providerBills as engineProviderBills,
  providerReplies as engineProviderReplies,
} from "@/lib/negotiationDocuments";
import { successFeeAmount, successFeePercentage, successFeeSaving } from "@/lib/successFee";
import type { AutomationNegotiation } from "@/types/automation-engine";
import { useT } from "@/lib/i18n/client";
import { DEFAULT_LANGUAGE, customerLanguage, type Language } from "@/lib/language";
import TableScroller from "@/components/TableScroller";

// "letter"/"summary" are gone: the provider's reply is a row in the
// document list now, and the route to payment is Check and Proceed.
type View = "list" | "pending" | "received" | "savings" | "payment" | "paid";

type CaseRow = {
  id: string;
  status: string;
  // The analysis is read at /dashboard/documents/[billId], which is where
  // the document row for it points.
  bill_id: string | null;
  bills: { filename: string; storage_url: string | null; uploaded_at: string; provider_name: string | null } | null;
  errors_detected: number | null;
  savings_found: number | null;
  appeal_letter_text: string | null;
  ai_summary_text: string | null;
  letter_sent_at: string | null;
  adjusted_total: number | null;
  negotiation_id: string | null;
};

// Phase 2 (AI) fields — errors_detected/savings_found/appeal_letter_text/
// ai_summary_text are real columns on cases, always null until the AI/OCR
// workstream populates them. These are the exact values shown until then.
// An em dash, not a number. These tiles used to fall back to
// MOCK_ERRORS_DETECTED "2" and MOCK_SAVINGS_FOUND "$2590" whenever the
// real figures were null, so a customer whose bill had not been analysed
// yet was shown two errors and $2,590 of savings belonging to no bill.
// The rest of the product stopped doing this in November; these two were
// missed.
const NOT_YET_KNOWN = "—";

// How often an open case asks whether anything has changed, and the least
// time between two of those questions when someone is switching windows.
const REFRESH_MS = 60_000;
const REFRESH_GAP_MS = 10_000;

function BackToCasesButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="mb-4 text-sm font-medium text-primary-600 hover:text-primary-700"
    >
      ← Back to cases
    </button>
  );
}

// In place of the files, which are the bill they already have.
function RepeatBillNote({
  letterId,
  caseId,
  t,
}: {
  letterId: string | null;
  caseId: string | null;
  t: ReturnType<typeof useT>;
}) {
  return (
    <div className="mt-3 rounded-xl border border-gray-100 bg-gray-50 px-3 py-2.5 text-sm text-gray-800">
      <p>
        {t("case.repeatBill")} {t(letterId ? "case.repeatBillCountered" : "case.repeatBillWithTeam")}
      </p>
      {letterId && caseId && (
        <a
          href={`/api/dashboard/cases/${caseId}/engine-letter/${letterId}`}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1.5 inline-block text-xs font-semibold text-primary-600 hover:underline"
        >
          {t("case.readCounter")}
        </a>
      )}
    </div>
  );
}

// `response_received` is no longer set by anything in the browser. It is
// written server-side by syncCaseFromNegotiation, from the engine's own
// reading of the provider's reply — see src/lib/caseStatusSync.ts. It is
// still mapped here because cases carry it, including the ones advanced
// by the dev button this replaced.
function viewForStatus(status: string): View {
  if (status === "response_received" || status === "resolved" || status === "payment_pending" || status === "paid" || status === "closed") {
    return "received";
  }
  return "pending";
}

export default function ActiveCasePage() {
  const t = useT();
  const [loading, setLoading] = useState(true);
  const [cases, setCases] = useState<CaseRow[]>([]);
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [view, setView] = useState<View>("list");
  const [billDoc, setBillDoc] = useState<BillDocument | null>(null);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [intentId, setIntentId] = useState<string | null>(null);
  const [chargeAmount, setChargeAmount] = useState<number | null>(null);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [confirmingPayment, setConfirmingPayment] = useState(false);
  // Opens by itself once the fee is paid; closing it leaves a button.
  const [showNewBill, setShowNewBill] = useState(false);
  // Kept from the moment of paying. The document list reloads then, and a
  // reload that fails must not take away the bill they have just bought.
  const [paidBillUrl, setPaidBillUrl] = useState<string | null>(null);
  const [currentFeePercentage, setCurrentFeePercentage] = useState<number | null>(null);
  // The language we WRITE to this customer in, from their profile. Not
  // the display language: someone who flips the site to English to read
  // a page still gets the account of their provider's reply in the
  // language they signed up in. See src/lib/language.ts.
  const [writeLanguage, setWriteLanguage] = useState<Language>(DEFAULT_LANGUAGE);

  // Reads the rows and returns them rather than setting state itself.
  //
  // Split that way for two reasons: the recovery effect below needs to
  // re-read after resuming an analysis rather than patching local state
  // with a guess at what the server now holds, and a function that sets
  // state synchronously cannot be called from an effect body
  // (react-hooks/set-state-in-effect). Every caller applies the result
  // after an await, which is what that rule is asking for.
  const fetchCases = useCallback(async () => {
    const supabase = createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return null;

    const [{ data }, { data: settings }, { data: profile }] = await Promise.all([
      supabase
        .from("cases")
        .select(
          "id, status, bill_id, bills(filename, storage_url, uploaded_at, provider_name), errors_detected, savings_found, appeal_letter_text, ai_summary_text, letter_sent_at, adjusted_total, negotiation_id",
        )
        .eq("user_id", user.id)
        // Completed cases live on their own page (/dashboard/completed).
        // The just-paid confirmation still shows here from local state.
        .not("status", "in", `(${COMPLETED_STATUSES.join(",")})`)
        .order("created_at", { ascending: false }),
      supabase.from("app_settings").select("success_fee_percentage").eq("id", 1).single(),
      supabase.from("profiles").select("communication_language").eq("id", user.id).single(),
    ]);
    return {
      language: customerLanguage(profile),
      rows: (data as unknown as CaseRow[]) ?? [],
      successFee: settings?.success_fee_percentage != null ? Number(settings.success_fee_percentage) : null,
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const loaded = await fetchCases();
      if (cancelled) return;
      if (loaded) {
        setCases(loaded.rows);
        setWriteLanguage(loaded.language);
        if (loaded.successFee != null) setCurrentFeePercentage(loaded.successFee);
      }
      setLoading(false);

      // Then ask the engine about every case in the list, not just the
      // one the customer opens.
      //
      // `cases.status` is a copy of what the engine last told us, and
      // until this call existed it was refreshed only by opening a case
      // or by the nightly cron. The Provider Response column reads that
      // copy, so a provider who replied this morning showed as "Pending"
      // on every row until the customer clicked into each one.
      //
      // Reported 2026-12-18 from a screenshot of two "Pending" rows
      // whose providers had written back three days earlier.
      //
      // After the list is on screen, never before it: this can take
      // seconds against a sleeping free-tier engine, and the rows we
      // already have are worth showing immediately. Silent on failure --
      // the customer did not ask for this and can do nothing about it.
      const res = await fetch("/api/dashboard/cases/reconcile").catch(() => null);
      if (cancelled || !res?.ok) return;
      const { changed } = (await res.json()) as { changed?: string[] };
      if (cancelled || !changed?.length) return;

      // Re-read rather than patching local state with a guess at what
      // the server now holds: the sync writes savings and the adjusted
      // total too, and the list prints the savings.
      const refreshed = await fetchCases();
      if (cancelled || !refreshed) return;
      setCases(refreshed.rows);
    })();
    return () => {
      cancelled = true;
    };
  }, [fetchCases]);



  const selectedCase = cases.find((c) => c.id === selectedCaseId) ?? null;


  useEffect(() => {
    if (!selectedCase?.bills) return;
    const bill = selectedCase.bills;
    const supabase = createClient();
    let cancelled = false;
    getBillDocuments(supabase, [
      { id: selectedCase.id, filename: bill.filename, storage_url: bill.storage_url, status: "uploaded", uploaded_at: bill.uploaded_at },
    ]).then(([doc]) => {
      if (!cancelled) setBillDoc(doc ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedCase]);

  // Key the fetched doc to the currently selected case so switching cases
  // doesn't briefly show the previous case's file while the new fetch is
  // still in flight.
  const activeBillDoc = billDoc?.id === selectedCase?.id ? billDoc : null;

  // Figma's Active Case lists the appeal letter, acknowledgement letter and
  // analysis alongside the bill — not the bill alone. These are the same
  // rows Completed Case and My Document build, so the three screens cannot
  // describe one case differently.
  const [docRows, setDocRows] = useState<CaseDocumentRow[]>([]);
  const [letterEvents, setLetterEvents] = useState<LetterEvent[]>([]);
  // Bumped by the refresh further down, for a document staff have added.
  const [docsVersion, setDocsVersion] = useState(0);
  const docsShownForRef = useRef<string | null>(null);
  // Declared before the effect that reads it; the engine fetch that fills
  // it lives further down with the rest of the negotiation state.
  const [negotiation, setNegotiation] = useState<AutomationNegotiation | null>(null);

  // The fee is a share of the reduction, not of the corrected bill:
  // $2,000 down to $500 is $1,500 saved, and the fee is that share of
  // $1,500. Shown as a figure because the screen sits next to an
  // "Adjusted Charges" card, and "% of the adjusted bill" next to $500
  // reads as a fifth of $500 — which is not what gets charged.
  //
  // Which reduction, though, is the question this used to get wrong. It
  // read `cases.savings_found` — the saving the ANALYSIS predicted —
  // while the card was charged on the same figure and the engine knew a
  // different one. Both now come from @/lib/successFee, so the number on
  // this screen is the number the customer's card is charged.
  //
  // `undefined` while the negotiation is still loading would read as "no
  // negotiation to ask" and briefly show the predicted figure, so the
  // engine's answer is only used once it has arrived.
  const feeNegotiation = selectedCase?.negotiation_id ? (negotiation ?? null) : undefined;
  const savingsBasis = successFeeSaving({
    savingsFound: selectedCase?.savings_found,
    negotiation: feeNegotiation,
  });
  // This case's own percentage, which an admin changing the setting does
  // not move. Null, and so not shown, until the negotiation has loaded.
  const feePercentage = successFeePercentage(feeNegotiation, currentFeePercentage);
  // Formats the same way admins enter it (e.g. "30" or "27.5"), never a
  // trailing ".00" for the common whole-number case.
  const successFeeLabel =
    feePercentage == null ? null : Number.isInteger(feePercentage) ? String(feePercentage) : feePercentage.toFixed(2);
  const savingsFound = savingsBasis.saving;
  const successFeeAmountValue =
    savingsFound != null && feePercentage != null
      ? successFeeAmount(savingsFound, feePercentage)
      : null;
  // Why there is no negotiation on screen, which is not the same question
  // as whether there is one. "none" means this case has not started one, or
  // has one and we read it; "unreachable" means we asked and could not get
  // an answer. The rows below say different things in those two cases --
  // see case.cantCheckNow.
  const [engineReach, setEngineReach] = useState<"ok" | "none" | "unreachable">("none");
  // Bumped by the "Try again" button on the unreachable notice, which is
  // the only thing a customer can usefully do about it.
  const [engineAttempt, setEngineAttempt] = useState(0);
  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      // Cleared inside the async path, not synchronously in the effect
      // body — react-hooks/set-state-in-effect.
      if (!selectedCase) {
        if (!cancelled) setDocRows([]);
        return;
      }
      const { data: events, error: eventsError } = await supabase
        .from("letter_events")
        .select("type, occurred_at")
        .eq("case_id", selectedCase.id);
      // A re-read that fails keeps the list already on screen.
      const alreadyShown = docsShownForRef.current === selectedCase.id;
      if (cancelled || (eventsError && alreadyShown)) return;
      setLetterEvents((events ?? []) as LetterEvent[]);

      const { data: stored, error: storedError } = await supabase
        .from("case_documents")
        .select("id, type, filename, storage_url, size_bytes, received_on, created_at")
        .eq("case_id", selectedCase.id);
      if (storedError && alreadyShown) return;
      const rows = await buildCaseDocumentRows(supabase, {
        bill: selectedCase.bills
          ? {
              filename: selectedCase.bills.filename,
              storage_url: selectedCase.bills.storage_url,
              uploaded_at: selectedCase.bills.uploaded_at,
            }
          : null,
        appealLetterText: selectedCase.appeal_letter_text,
        letterSentAt: selectedCase.letter_sent_at,
        hasAnalysis: selectedCase.savings_found != null,
        analysisDate: selectedCase.bills?.uploaded_at ?? null,
        // My Documents stopped listing the analysis -- it lists the
        // customer's own uploads now -- so this row is how it is reached.
        // It is the only place it can be read from without being in the
        // middle of the upload flow.
        // `from=case` so the sidebar keeps Active Case highlighted. The
        // analysis lives under /dashboard/documents/, so opening it from
        // here used to move the highlight to My Document and make it look
        // as though the customer had left their case.
        analysisUrl: selectedCase.bill_id
          ? `/dashboard/documents/${selectedCase.bill_id}?from=case`
          : null,
        // The letter itself, rather than nothing. Without this the
        // "Appeal Letter" row rendered with no link at all and the only
        // way to read it was inside the analysis page.
        appealLetterUrl: `/api/dashboard/cases/${selectedCase.id}/appeal-letter`,
        stored: stored ?? [],
        // The letters the engine has sent on this case. Without them the
        // flow told the customer "we have asked for the itemized bill and
        // the documentation for each disputed item" while the Follow Up
        // Letter row beside that sentence stayed greyed out, because the
        // letter is a message in the engine, not a file anyone uploaded
        // (reported 2026-12-18).
        engineLetters: engineLetters(negotiation),
        // The provider's reply, through the same rule the completed case
        // and the admin screen use, rather than the bespoke row patch
        // this page used to do on its own -- three screens deciding
        // separately whether a provider had answered is how they came to
        // disagree about it.
        providerReplies: engineProviderReplies(negotiation),
        providerReplyAnchor: "#provider-reply",
        // The corrected bill, which until now reached this screen only
        // when staff had uploaded it by hand. The panel below already
        // knew better -- `correctedBillReady` reads the engine -- so the
        // same case was saying "New Bill / Received" in one place and
        // "Not available yet" in the list directly above it.
        revisedBill: negotiation?.revised_bill_available
          ? {
              receivedAt: negotiation.revised_bill_received_at ?? null,
              hasPdf: negotiation.revised_bill_has_pdf,
            }
          : null,
        // Status first, engine second -- the same order the completed
        // screen uses, so the two cannot disagree about whether this
        // case has been paid for.
        completionFeePaid: nothingIsOwed(selectedCase.status) || Boolean(negotiation?.completion_paid),
        revisedBillUrl: `/api/dashboard/cases/${selectedCase.id}/revised-bill/pdf`,
        // The line-by-line statement the provider sent, which is a
        // different document from the corrected bill above and free --
        // see `providerBills`. Reported 2026-12-23: the provider sent one
        // and the only thing on the screen was "New Bill / Not yet
        // available", which was the truth about the corrected bill and no
        // answer at all about the statement in hand.
        providerBills: engineProviderBills(negotiation),
        providerBillUrl: (messageId, index) =>
          `/api/dashboard/cases/${selectedCase.id}/replies/${messageId}/attachments/${index}`,
        engineLetterUrl: (messageId) =>
          `/api/dashboard/cases/${selectedCase.id}/engine-letter/${messageId}`,
      });
      if (cancelled) return;
      setDocRows(rows);
      docsShownForRef.current = selectedCase.id;
    })();
    return () => {
      cancelled = true;
    };
    // `negotiation` as well as `selectedCase`: the engine letters arrive
    // on a second round trip, so without it the list would be built once
    // from nothing and never rebuilt when they landed.
  }, [selectedCase, negotiation, docsVersion]);

  // Whether the provider actually opened the appeal letter (Figma
  // 815:3326) — derived from Resend's webhook events.
  const letterTracking = summarizeLetterEvents(letterEvents, selectedCase?.letter_sent_at ?? null);

  // Recovery for a case that was paid for but never analysed.
  //
  // The analysis used to run in exactly one place: an effect on the upload
  // screen, fired once, gated on a case id the client had just raced the
  // Stripe webhook for. Lose that race and the case landed here at
  // `scanning` with no analysis and no negotiation, and nothing in the
  // product could ever start it — the upload screen's stage is client-only
  // state that resets on reload, and the admin retry button is inert by
  // design. Two real paid cases were stranded that way on 2026-11-10/11.
  //
  // The webhook ordering fix stops new ones happening. This is what gets
  // the existing ones moving, and the second chance that means a single
  // missed moment is no longer terminal. /api/dev/process-with-ai is
  // idempotent — it returns the stored analysis rather than re-paying for
  // one — so running it on open is safe for a case that already has it.
  //
  // A ref, not state, so the effect body sets nothing synchronously and
  // one case cannot be resumed twice by a re-render.
  const recoveryStartedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedCase) return;
    // Only a case that is genuinely stuck before the analysis: still
    // scanning, no negotiation, and nothing read yet.
    const stuck =
      selectedCase.status === "scanning" &&
      !selectedCase.negotiation_id &&
      selectedCase.errors_detected === null &&
      !selectedCase.appeal_letter_text;
    if (!stuck || recoveryStartedRef.current === selectedCase.id) return;

    recoveryStartedRef.current = selectedCase.id;
    const caseId = selectedCase.id;
    let cancelled = false;
    (async () => {
      const res = await fetch("/api/dev/process-with-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ caseId }),
      }).catch(() => null);

      if (!res?.ok) {
        // Left for the next open to try again rather than reported on
        // screen: the customer did not ask for this and can do nothing
        // about it.
        recoveryStartedRef.current = null;
        console.error("Could not resume the analysis for case", caseId, res?.status ?? "network error");
        return;
      }
      // Re-read so the analysis, the status and the negotiation link all
      // come from the server rather than being guessed at here.
      const loaded = await fetchCases();
      if (cancelled || !loaded) return;
      setCases(loaded.rows);
      setWriteLanguage(loaded.language);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedCase, fetchCases]);

  // Step 3 "Follow" from services/automation-engine/INTEGRATION.md: the
  // engine owns the negotiation's state, so the only way to know where a
  // case actually stands is to ask it when the page opens. Only cases the
  // engine is running have a negotiation_id, so everything else — and the
  // whole app while the engine is undeployed — skips this entirely.

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!selectedCase?.negotiation_id) {
        if (!cancelled) {
          setNegotiation(null);
          setEngineReach("none");
        }
        return;
      }
      const res = await fetch(`/api/dashboard/cases/${selectedCase.id}/negotiation`).catch(() => null);
      if (cancelled) return;
      // A failure here means we cannot say where the case stands, so the
      // page shows nothing rather than a stale or invented status -- and
      // now says that it cannot say, rather than letting every row that
      // depends on this answer read as a finished "Not yet available".
      //
      // A 404 is not a failure: it means this case has no negotiation, which
      // is a real answer. Anything else (502/503 from the route when the
      // engine is down, or no response at all) is us being unable to ask.
      const fetched = res?.ok ? ((await res.json()) as AutomationNegotiation) : null;
      setNegotiation(fetched);
      setEngineReach(res?.ok ? "ok" : res?.status === 404 ? "none" : "unreachable");

      // That request also reconciles cases.status server-side, so the row
      // we loaded can already be out of date. Reflecting it here saves a
      // refetch and keeps the Response step and the list column in step
      // with what the engine just told us.
      if (fetched && providerHasResponded(fetched.status) && viewForStatus(selectedCase.status) !== "received") {
        setCases((prev) =>
          prev.map((c) => (c.id === selectedCase.id ? { ...c, status: "response_received" } : c)),
        );
        setView("received");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedCase, engineAttempt]);

  // Keeps an open case up to date. Everything above loads once, so a page
  // left open went on saying "We're confirming what this bill saves you"
  // hours after the bill was unlocked (reported 2026-12-30).
  //
  // Only on the two case views. The payment steps are left alone: nothing
  // should move under someone who is entering a card.
  const openCaseId = view === "pending" || view === "received" ? (selectedCase?.id ?? null) : null;
  const openNegotiationId = selectedCase?.negotiation_id ?? null;
  useEffect(() => {
    if (!openCaseId) return;
    let cancelled = false;
    let running = false;
    let lastRun = Date.now();

    async function refresh() {
      if (running || document.visibilityState !== "visible" || Date.now() - lastRun < REFRESH_GAP_MS) return;
      running = true;
      lastRun = Date.now();
      try {
        // Before the case row, because this request also brings the row's
        // status up to date.
        if (openNegotiationId) {
          const res = await fetch(`/api/dashboard/cases/${openCaseId}/negotiation`);
          const fetched = res.ok ? ((await res.json()) as AutomationNegotiation) : null;
          if (cancelled) return;
          // Nobody asked for this check, so a failed one changes nothing.
          if (fetched) {
            setNegotiation((prev) => (JSON.stringify(prev) === JSON.stringify(fetched) ? prev : fetched));
            setEngineReach("ok");
          }
        }
        const fresh = (await fetchCases())?.rows.find((c) => c.id === openCaseId);
        if (cancelled) return;
        // A case that has just been completed is no longer in that list.
        // It stays on screen as it was rather than vanishing mid-read.
        if (fresh) {
          setCases((prev) =>
            prev.some((c) => c.id === fresh.id && JSON.stringify(c) !== JSON.stringify(fresh))
              ? prev.map((c) => (c.id === fresh.id ? fresh : c))
              : prev,
          );
          if (viewForStatus(fresh.status) === "received") setView("received");
        }
        setDocsVersion((n) => n + 1);
      } catch {
        // Offline, most likely. The next one tries again.
      } finally {
        running = false;
      }
    }

    const interval = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [openCaseId, openNegotiationId, fetchCases]);

  const engineUnreachable = engineReach === "unreachable";

  const negotiationStatus = negotiation ? describeNegotiationStatus(negotiation.status, writeLanguage) : null;
  const negotiationSavings = negotiation ? agreedSavings(negotiation) : null;
  const notices = negotiation ? clientNotices(negotiation) : [];

  // The provider's reply. It reaches us as an email on the engine's
  // thread -- the engine reads the mailbox, files it as an INBOUND
  // message and moves the negotiation on -- so there is no file for
  // anyone to upload and nothing was putting it in front of the customer.
  //
  // What that meant in production on 2026-11-13: a provider accepted the
  // settlement, the customer was emailed "your provider responded", and
  // the case screen they then opened said "With our team" with the
  // Provider Responses row still reading "Pending". The reply existed,
  // had been read and had moved the case; it was simply never shown.
  const providerReplies = (negotiation?.messages ?? []).filter((m) => m.direction === "INBOUND");


  // buildCaseDocumentRows fills the provider-response row now, so there
  // is nothing left to patch here.
  const rowsToShow = docRows;

  // Figma labels this "ADJUSTED BILL"; the stored type is new_bill. A bill
  // still waiting for its amount is not one yet: it leads to a payment that
  // cannot be taken.
  const adjustedBillDoc = docRows.find((d) => d.label === "New Bill" && d.available && !d.awaitingPrice) ?? null;

  // The corrected bill arrives two ways: uploaded by staff as a case
  // document, or sent to the engine by the provider. Only the first used
  // to reach this screen, so a case whose bill the engine was holding
  // showed no way forward at all -- not the comparison, not the fee, not
  // a download.
  const correctedBillReady = Boolean(negotiation?.revised_bill_available);
  const correctedBillPaid = Boolean(negotiation?.completion_paid);
  // Where the bill the fee buys is opened from: the engine's copy, or the
  // one staff uploaded.
  const newBillUrl =
    correctedBillReady && selectedCaseId
      ? `/api/dashboard/cases/${selectedCaseId}/revised-bill/pdf`
      : adjustedBillDoc
        ? `/api/dashboard/case-documents/${adjustedBillDoc.id}`
        : null;
  // The same question the document list asks before it links a bill.
  const casePaid = correctedBillPaid || (selectedCase ? nothingIsOwed(selectedCase.status) : false);

  // The only way back to the case list from any non-list view — none of
  // them had one before, including mid-payment, so a user who clicked
  // into a case could only leave via the sidebar (which remounts this
  // page from scratch) or browser back (which, since no history entry
  // was pushed for these client-side view changes, leaves the dashboard
  // section entirely instead of just closing the detail view).
  function backToList() {
    setView("list");
    setSelectedCaseId(null);
    setClientSecret(null);
    setIntentId(null);
    setChargeAmount(null);
    setPaymentError(null);
    setPaidBillUrl(null);
    setShowNewBill(false);
  }

  // Stable, because the viewer takes focus whenever this changes.
  const closeNewBill = useCallback(() => setShowNewBill(false), []);

  function showPaid() {
    setCases((prev) => prev.map((c) => (c.id === selectedCaseId ? { ...c, status: "paid" } : c)));
    setPaidBillUrl(newBillUrl);
    setShowNewBill(true);
    setView("paid");
  }

  // Real success-fee flow — only actually chargeable once the case has
  // real errors_detected/savings_found (Phase 2/AI territory, always null
  // today). Until then this reliably 409s and the "savings" view's mock
  // amounts stay exactly as they are — that content is Phase 2's, not
  // this step's, to make real.
  //
  // Says whether the payment already on screen is still the right one, was
  // replaced by a new one, or cannot be made at all (paid, or an error).
  async function openSuccessFeePayment(): Promise<"unchanged" | "replaced" | "stopped"> {
    if (!selectedCaseId) return "stopped";

    const res = await fetch("/api/payments/create-intent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "success_fee", caseId: selectedCaseId }),
    });
    const body = await res.json();

    if (!res.ok) {
      setPaymentError(
        res.status === 409
          ? "This case hasn't finished being analyzed yet — payment isn't available until it has."
          : (body?.error ?? "Failed to start payment. Please try again."),
      );
      return "stopped";
    }
    if (body.noFeeOwed || body.alreadyPaid) {
      showPaid();
      return "stopped";
    }
    if (body.intentId === intentId && body.amount === chargeAmount) return "unchanged";
    setClientSecret(body.clientSecret);
    setIntentId(body.intentId);
    setChargeAmount(body.amount ?? null);
    setView("payment");
    return "replaced";
  }

  async function handlePayWithCard() {
    setPaymentError(null);
    if ((await openSuccessFeePayment()) === "unchanged") setView("payment");
  }

  // The provider can send a different balance while this screen sits open.
  // Asked again at the moment of paying, so the card is never charged for
  // a fee that is no longer the fee.
  async function confirmFeeUnchanged(): Promise<boolean> {
    setPaymentError(null);
    try {
      const outcome = await openSuccessFeePayment();
      if (outcome === "replaced") setPaymentError(t("pay.feeChanged"));
      return outcome === "unchanged";
    } catch {
      setPaymentError(t("pay.failed"));
      return false;
    }
  }

  async function handlePaymentConfirmed() {
    setConfirmingPayment(true);
    setPaymentError(null);
    if (!intentId) {
      setConfirmingPayment(false);
      return;
    }

    const result = await pollPaymentStatus(intentId);
    setConfirmingPayment(false);

    if (result.status === "failed") {
      setPaymentError(t("pay.failed"));
      return;
    }
    if (result.status === "pending") {
      setPaymentError("Still confirming your payment — please wait a moment and try again.");
      return;
    }

    showPaid();
  }

  if (loading) {
    return (
      <div>
        <PageHeading title={t("case.title")} />
        <p className="text-sm text-gray-400">{t("case.loading")}</p>
      </div>
    );
  }

  if (view === "list") {
    return (
      <div>
        <PageHeading title={t("case.title")} />
        {cases.length === 0 ? (
          <div className="rounded-2xl bg-white p-10 text-center text-sm text-gray-500 shadow-sm">
            {t("case.empty")}
          </div>
        ) : (
          <TableScroller className="rounded-2xl bg-white shadow-sm">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead>
                <tr className="bg-primary-50 text-xs font-semibold uppercase tracking-wide text-primary-700">
                  <th className="px-4 py-3">{t("table.bill")}</th>
                  <th className="px-4 py-3">{t("table.provider")}</th>
                  <th className="px-4 py-3">{t("case.uploadDate")}</th>
                  <th className="px-4 py-3">{t("case.appealLetter")}</th>
                  <th className="px-4 py-3">{t("case.providerResponse")}</th>
                  <th className="px-4 py-3">{t("case.proposedSavings")}</th>
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody>
                {cases.map((row) => {
                  const responded = viewForStatus(row.status) === "received";
                  return (
                    <tr
                      key={row.id}
                      onClick={() => {
                        setSelectedCaseId(row.id);
                        setView(viewForStatus(row.status));
                      }}
                      className="cursor-pointer border-t border-gray-50 hover:bg-gray-50"
                    >
                      <td className="flex items-center gap-2 px-4 py-3">
                        <span className="text-accent-500">📄</span>
                        {row.bills?.filename ?? "Bill"}
                      </td>
                      <td className="px-4 py-3 text-gray-600">{row.bills?.provider_name ?? "—"}</td>
                      <td className="px-4 py-3 text-gray-600">
                        {row.bills?.uploaded_at
                          ? new Date(row.bills.uploaded_at).toLocaleDateString("en-US", {
                              month: "short",
                              day: "numeric",
                              year: "numeric",
                            })
                          : "—"}
                      </td>
                      <td
                        className={`px-4 py-3 font-medium ${row.letter_sent_at ? "text-primary-600" : "text-gray-400"}`}
                      >
                        {row.letter_sent_at ? t("case.letterSent") : t("case.letterNotSent")}
                      </td>
                      <td className={`px-4 py-3 font-medium ${responded ? "text-primary-600" : "text-accent-600"}`}>
                        {responded ? t("case.received") : t("case.pending")}
                      </td>
                      {/* The real figure. This used to print a flat
                          $2,345 for every case with a response, which was
                          indistinguishable from a measurement. */}
                      <td className="px-4 py-3 text-gray-800">
                        {row.savings_found != null
                          ? `$${Number(row.savings_found).toLocaleString()}`
                          : "..........."}
                      </td>
                      <td className="px-4 py-3 text-gray-400">⋮</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScroller>
        )}
      </div>
    );
  }

  if (view === "savings") {
    return (
      <div>
        <BackToCasesButton onClick={backToList} />
        <PageHeading title={t("case.title")} />
        <div className="grid gap-6 sm:grid-cols-2">
          <div className="rounded-2xl bg-white p-6 shadow-sm">
            <div className="flex items-center justify-between">
              <p className="text-sm font-bold uppercase tracking-wide text-primary-700">{t("case.originalBill")}</p>
              {activeBillDoc?.downloadUrl ? (
                <a
                  href={activeBillDoc.downloadUrl}
                  className="rounded-full border border-primary-600 px-4 py-2 text-xs font-semibold text-primary-700"
                >
                  ⬇ Download as PDF
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  title={t("case.originalUnavailable")}
                  className="cursor-not-allowed rounded-full border border-gray-200 px-4 py-2 text-xs font-semibold text-gray-400"
                >
                  ⬇ Download as PDF
                </button>
              )}
            </div>
            <div className="relative mt-4 overflow-hidden">
              <BillPreview
                src={activeBillDoc?.previewUrl ?? null}
                isImage={activeBillDoc?.isImage ?? true}
                fileName={activeBillDoc?.filename ?? null}
              />
              <WatermarkOverlay />
            </div>
          </div>
          <div className="rounded-2xl bg-white p-6 shadow-sm">
            <div className="flex items-center justify-between">
              <p className="text-sm font-bold uppercase tracking-wide text-primary-700">{t("case.adjustedBill")}</p>
              {/* A real download once it has been paid for. The engine
                  releases the file at that point and this button was
                  still disabled, so the thing the customer had just
                  bought stayed out of reach on the screen they bought it
                  from. */}
              {correctedBillPaid && selectedCaseId ? (
                <a
                  href={`/api/dashboard/cases/${selectedCaseId}/revised-bill/pdf`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-full border border-primary-600 px-4 py-2 text-xs font-semibold text-primary-700"
                >
                  ⬇ Download as PDF
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  title={t("case.availableAfterPayment")}
                  className="cursor-not-allowed rounded-full border border-gray-200 px-4 py-2 text-xs font-semibold text-gray-400"
                >
                  ⬇ Download as PDF
                </button>
              )}
            </div>
            {/* Blurred until the fee is paid: the adjusted bill is the
                thing being bought, so it is shown enough to see it exists
                and not enough to use. The blur is on the preview itself,
                and there is no download link beside it. */}
            <div className="relative mt-4 overflow-hidden">
              <div className="blur-sm" aria-hidden="true">
                {adjustedBillDoc?.previewUrl ? (
                  <iframe
                    src={adjustedBillDoc.previewUrl}
                    title=""
                    tabIndex={-1}
                    className="pointer-events-none h-[320px] w-full rounded-lg border border-gray-100"
                  />
                ) : (
                  // No adjusted bill exists until the provider sends one,
                  // so there is nothing real to show. It used to render a
                  // fabricated statement here, behind a blur, which read as
                  // a preview of a document that does not exist.
                  <BillPreview fileName={null} />
                )}
              </div>
              <div className="absolute inset-0 flex items-center justify-center">
                <p className="rounded-full bg-white/90 px-4 py-2 text-xs font-semibold text-gray-600 shadow-sm">
                  {t("case.lockedUntilPaid")}
                </p>
              </div>
              <WatermarkOverlay />
            </div>
          </div>
        </div>

        {/* Figma 817:4651 shows the overcharge beside the corrected total,
            not the corrected total alone. */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-white p-6 shadow-sm">
          <div className="flex flex-wrap gap-4">
            <div className="rounded-xl border border-[#ebebeb] px-5 py-3">
              <p className="text-xs font-medium uppercase tracking-wide text-[#a6b1bb]">{t("case.overBilled")}</p>
              <p className="mt-1 text-2xl font-bold text-[#d90000]">
                {selectedCase?.savings_found != null
                  ? `$${Number(selectedCase.savings_found).toLocaleString()}`
                  : "—"}
              </p>
            </div>
            <div className="rounded-xl border border-[#ebebeb] px-5 py-3">
              <p className="text-xs font-medium uppercase tracking-wide text-[#a6b1bb]">{t("case.adjustedCharges")}</p>
              <p className="mt-1 text-2xl font-bold text-[#009966]">
                {selectedCase?.adjusted_total != null
                  ? `$${Number(selectedCase.adjusted_total).toLocaleString()}`
                  : "—"}
              </p>
            </div>
          </div>
          <div className="text-right">
            {successFeeLabel && (
              <p className="max-w-xs text-xs text-gray-400">
                {successFeeAmountValue != null && savingsFound != null ? (
                  <>
                    Our fee is {successFeeLabel}% of the ${savingsFound.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} we saved you —{" "}
                    <span className="font-semibold text-gray-600">
                      ${successFeeAmountValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </span>
                    .
                  </>
                ) : (
                  <>Our fee is {successFeeLabel}% of what we save you, never of the corrected bill.</>
                )}
              </p>
            )}
            {paymentError && <p className="mt-2 max-w-xs text-xs text-danger">{paymentError}</p>}
            <button
              type="button"
              onClick={handlePayWithCard}
              className="mt-2 rounded-full bg-primary-600 px-6 py-2.5 text-sm font-semibold text-white hover:bg-primary-700"
            >
              {t("case.payWithCard")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (view === "payment") {
    const total = chargeAmount != null ? `$${chargeAmount.toFixed(2)}` : "$1,000";
    return (
      <div>
        <BackToCasesButton onClick={backToList} />
        <PageHeading title={t("case.title")} />
        <div className="rounded-2xl bg-white p-6 shadow-sm">
          {clientSecret ? (
            <>
              <PaymentForm
                clientSecret={clientSecret}
                lineItems={[{ label: t("pay.successFee"), value: total }]}
                total={total}
                onSuccess={handlePaymentConfirmed}
                beforeConfirm={confirmFeeUnchanged}
              />
              {confirmingPayment && (
                <p className="mt-3 text-center text-sm text-gray-500">{t("case.confirmingPayment")}</p>
              )}
              {paymentError && <p className="mt-3 text-center text-sm text-danger">{paymentError}</p>}
            </>
          ) : (
            <p className="py-10 text-center text-sm text-gray-400">{t("case.loadingPaymentForm")}</p>
          )}
        </div>
      </div>
    );
  }

  if (view === "paid") {
    return (
      <div>
        <BackToCasesButton onClick={backToList} />
        <PageHeading title={t("case.title")} />
        <div className="rounded-2xl bg-white p-8 text-center shadow-sm">
          <p className="text-2xl font-bold text-primary-700">{t("case.paymentSuccessful")}</p>
          <p className="mt-2 text-sm text-gray-500">
            {t("case.closedUnlocked")}
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            {paidBillUrl && (
              <button
                type="button"
                onClick={() => setShowNewBill(true)}
                className="rounded-full bg-primary-600 px-6 py-2.5 text-sm font-semibold text-white hover:bg-primary-700"
              >
                {t("case.openNewBill")}
              </button>
            )}
            <Link
              href="/testimonial"
              className={`inline-flex rounded-full px-6 py-2.5 text-sm font-semibold ${
                paidBillUrl
                  ? "border border-primary-600 text-primary-700 hover:bg-primary-50"
                  : "bg-primary-600 text-white hover:bg-primary-700"
              }`}
            >
              {t("case.rateUs")}
            </Link>
          </div>
        </div>
        {showNewBill && paidBillUrl && (
          <DocumentViewer
            title={t("case.newBill")}
            url={paidBillUrl}
            downloadUrl={`${paidBillUrl}?download=1`}
            onClose={closeNewBill}
          />
        )}
      </div>
    );
  }

  return (
    <div>
      <BackToCasesButton onClick={backToList} />
      <PageHeading title={t("case.title")} />

      {/* Where the negotiation actually stands, straight from the engine
          that is running it. Absent for cases it is not running — the
          screen says nothing rather than guessing. */}
      {negotiationStatus && negotiation && (
        <div
          className={`mb-6 rounded-2xl border-l-4 bg-white p-5 shadow-sm ${
            negotiationStatus.tone === "attention"
              ? "border-accent-500"
              : negotiationStatus.tone === "good" || negotiationStatus.tone === "done"
                ? "border-primary-600"
                : "border-gray-200"
          }`}
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-semibold text-gray-900">{negotiationStatus.label}</p>
            <p className="text-xs text-gray-400">
              Updated{" "}
              {new Date(negotiation.updated_at).toLocaleString("en-US", {
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              })}
            </p>
          </div>
          <p className="mt-1 text-sm text-gray-500">{negotiationStatus.detail}</p>

          {/* Only shown once the provider has agreed a figure. The audit's
              estimate is not a reduction and must not read like one. */}
          {negotiationSavings != null && negotiation.settled_amount != null && (
            <p className="mt-3 text-sm text-gray-600">
              {t("case.agreed")}{" "}
              <span className="font-semibold text-gray-900">${negotiation.settled_amount.toLocaleString()}</span>{" "}
              down from ${patientBalance(negotiation).toLocaleString()} —{" "}
              <span className="font-semibold text-primary-600">${negotiationSavings.toLocaleString()} saved</span>
            </p>
          )}

          {notices.length > 0 && (
            <ul className="mt-4 space-y-2 border-t border-gray-50 pt-3">
              {notices.slice(-3).map((notice) => (
                <li key={notice.id} className="text-xs text-gray-500">
                  <span className="text-gray-400">
                    {new Date(notice.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                  </span>{" "}
                  {notice.subject || notice.content_markdown}
                  {/* The body as well as the subject. The subject is a
                      headline -- "Hospital agreed - we are checking it
                      before confirming" -- and the body is the part that
                      says what they agreed to and that nothing is at
                      risk. Dropping it left the customer with the
                      headline alone. */}
                  {notice.subject && notice.content_markdown && (
                    <span className="mt-0.5 block text-gray-500">{notice.content_markdown}</span>
                  )}
                </li>
              ))}
            </ul>
          )}

          {/* The corrected bill, once it is really here.
              
              Until now this was a bare link to the PDF, and the engine
              holds that file behind the completion fee -- so a customer
              told their bill was ready clicked it and got a 402 with
              nowhere to go. The bill is what they are buying, so the
              control has to lead to the payment, and only become a
              download once the fee is paid. */}
          {negotiation.revised_bill_available &&
            selectedCaseId &&
            (negotiation.completion_paid ? (
              <a
                href={`/api/dashboard/cases/${selectedCaseId}/revised-bill/pdf`}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-4 inline-block rounded-full bg-primary-600 px-5 py-2 text-sm font-semibold text-white hover:bg-primary-700"
              >
                {t("case.viewCorrected")}
              </a>
            ) : (
              <button
                type="button"
                onClick={() => setView("savings")}
                className="mt-4 inline-block rounded-full bg-primary-600 px-5 py-2 text-sm font-semibold text-white hover:bg-primary-700"
              >
                {t("case.checkAndProceed")}
              </button>
            ))}
        </div>
      )}

      {/* What the provider actually said. Our account of it is the panel
          above, in the language the customer signed up in; this is their
          words, in the language they wrote them -- the reply, the letters
          we send and the corrected bill all stay as sent. */}
      {providerReplies.length > 0 && (
        <div id="provider-reply" className="mb-6 rounded-2xl bg-white p-6 shadow-sm">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-semibold uppercase tracking-wide text-primary-700">
              {t("case.providerReply")}
            </p>
            <span className="text-sm font-medium text-primary-600">{t("case.received")}</span>
          </div>
          <p className="mt-1 text-xs text-gray-400">{t("case.providerReplyNote")}</p>
          {providerReplies.map((reply) => (
            <div key={reply.id} className="mt-4 border-t border-gray-50 pt-4 first:mt-3 first:border-0 first:pt-0">
              <p className="text-xs text-gray-400">
                {new Date(reply.created_at).toLocaleString("en-US", {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                })}
                {reply.sender ? ` · ${reply.sender}` : ""}
              </p>
              <p className="mt-2 whitespace-pre-wrap break-words text-sm text-gray-800">
                {stripQuotedTail(reply.content_markdown ?? "")}
              </p>
              {isRepeatBill(reply) && (
                <RepeatBillNote
                  letterId={counterTo(negotiation, reply)?.id ?? null}
                  caseId={selectedCaseId}
                  t={t}
                />
              )}
              {/* What they attached. Before this the reply said "the
                  itemised statement is attached" and nothing was: the
                  engine read the file for its revised-bill check and
                  dropped it. The corrected bill never appears here --
                  that one is stored against the negotiation, behind the
                  completion fee, and is listed in the documents table
                  below. */}
              {!isRepeatBill(reply) && (reply.attachments ?? []).length > 0 && (
                <div className="mt-3 rounded-xl border border-gray-100 bg-gray-50 px-3 py-2.5">
                  <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                    {t("case.replyAttachments")}
                  </p>
                  <ul className="mt-2 space-y-1.5">
                    {(reply.attachments ?? []).map((file) => {
                      const href = `/api/dashboard/cases/${selectedCaseId}/replies/${reply.id}/attachments/${file.index}`;
                      return (
                        <li key={file.index} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span className="text-sm text-gray-800">
                            📎 {file.filename || `#${file.index + 1}`}
                          </span>
                          {/* Named but not linked while it is withheld:
                              this card was the second way to open a bill
                              nobody had paid for (2026-12-29). */}
                          {reply.attachments_locked && !casePaid ? (
                            <span className="text-xs text-gray-500">🔒 {t("case.confirmingAmount")}</span>
                          ) : (
                            <>
                              <a
                                href={href}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-xs font-semibold text-primary-600 hover:underline"
                              >
                                {t("case.viewAttachment")}
                              </a>
                              <a
                                href={`${href}?download=1`}
                                className="text-xs font-semibold text-primary-600 hover:underline"
                              >
                                {t("case.downloadAttachment")}
                              </a>
                            </>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_auto]">
        <div className="rounded-2xl bg-white p-6 shadow-sm">
          {engineUnreachable && (
            <div
              role="status"
              className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800"
            >
              <span>{t("case.engineUnreachable")}</span>
              <button
                type="button"
                onClick={() => setEngineAttempt((n) => n + 1)}
                className="rounded-full border border-amber-400 bg-white px-3.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100"
              >
                {t("dash.tryAgain")}
              </button>
            </div>
          )}
          {rowsToShow.map((doc) => (
            <div
              key={doc.id}
              className="flex items-center justify-between border-b border-gray-50 py-3 last:border-0"
            >
              <div className="flex items-center gap-3">
                <span className={doc.available ? "text-accent-500" : "text-gray-300"}>📄</span>
                <div>
                  <p className={`text-sm font-medium ${doc.available ? "text-gray-800" : "text-gray-400"}`}>
                    {doc.label}
                  </p>
                  <p className="text-xs text-gray-400">
                    {doc.available
                      ? doc.status
                      : engineUnreachable && dependsOnEngine(doc)
                        ? t("case.cantCheckNow")
                        : t("case.notYetAvailable")}
                    {doc.sizeLabel ? ` · ${doc.sizeLabel}` : ""}
                    {doc.date
                      ? ` · ${new Date(doc.date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`
                      : ""}
                  </p>
                  {doc.locked && (
                    <p className="text-xs text-gray-500">
                      🔒 {t(doc.awaitingPrice ? "case.confirmingAmount" : "case.unlocksWithFee")}
                    </p>
                  )}
                  {doc.id === "appeal-letter" && letterTracking.sent && (
                    <p
                      // Delivery is a fact and a failure is actionable, so
                      // only a failure is coloured as one.
                      //
                      // No open count and no "last opened": those are the
                      // team's to read, not the customer's (asked for
                      // 2026-12-21). They are still recorded and still
                      // shown on the admin case screen -- see
                      // describeLetterDelivery for why a pixel load is a
                      // figure the team can weigh and the customer cannot.
                      className={`text-xs ${letterTracking.bounced ? "text-danger" : "text-gray-500"}`}
                    >
                      {describeLetterDelivery(letterTracking)}
                    </p>
                  )}
                </div>
              </div>
              {doc.previewUrl ? (
                <div className="flex shrink-0 items-center gap-4">
                  {/* Two kinds of row land here. A file opens in a new
                      tab; the analysis and the provider's reply are part
                      of this app -- a page and a card further down this
                      screen -- and opening those in a new tab would lose
                      the case the customer is reading. */}
                  {!opensInNewTab(doc.previewUrl) ? (
                    <Link href={doc.previewUrl} className="text-sm font-medium text-primary-600">
                      👁 View
                    </Link>
                  ) : (
                    <a
                      href={doc.previewUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-sm font-medium text-primary-600"
                    >
                      👁 View
                    </a>
                  )}
                  {/* While a case is active everything is view-only — the
                      documents become downloadable once it completes. The
                      exception is the customer's own medical bill, which
                      they uploaded and already hold a copy of. */}
                  {doc.id === "original-bill" && doc.downloadUrl && (
                    <a href={doc.downloadUrl} className="text-sm font-medium text-primary-600">
                      ⬇ Download
                    </a>
                  )}
                </div>
              ) : doc.locked && !doc.awaitingPrice ? (
                // The bill is what the fee buys, so the row leads to paying
                // for it. It showed a dash, and nothing happened on a click.
                <button
                  type="button"
                  onClick={() => setView("savings")}
                  className="shrink-0 text-sm font-medium text-primary-600 hover:text-primary-700"
                >
                  {t("case.payToOpen")}
                </button>
              ) : (
                <span className="text-sm text-gray-400">
                  {doc.available
                    ? "—"
                    : engineUnreachable && dependsOnEngine(doc)
                      ? t("case.statusUnknown")
                      : t("case.pending")}
                </span>
              )}
            </div>
          ))}
          {rowsToShow.length === 0 && <p className="py-3 text-sm text-gray-400">{t("case.noDocuments")}</p>}
        </div>

        <div className="grid grid-cols-2 gap-4">
          {[
            { label: t("stats.billAnalyzed"), value: "1" },
            {
              label: t("stats.savingsFound"),
              // Deliberately the stored column, not the engine's
              // agreedSavings(), even though the negotiation panel above
              // has it. The success fee is computed from savings_found
              // and shown as a figure further down this screen, so
              // sourcing this tile differently would put two different
              // savings numbers in front of the customer with the fee
              // matching only one of them. Whatever writes a settlement
              // should write savings_found; this tile follows it.
              value:
                selectedCase?.savings_found != null
                  ? `$${Number(selectedCase.savings_found).toLocaleString()}`
                  : NOT_YET_KNOWN,
            },
            {
              label: t("stats.errorsDetected"),
              value:
                selectedCase?.errors_detected != null ? String(selectedCase.errors_detected) : NOT_YET_KNOWN,
            },
            { label: t("stats.appealGenerated"), value: "1" },
          ].map((stat) => (
            <div key={stat.label} className="rounded-2xl bg-white p-4 shadow-sm">
              <p className="text-xs font-medium uppercase tracking-wide text-gray-400">
                {stat.label}
              </p>
              <p className="mt-2 text-2xl font-bold text-gray-900">{stat.value}</p>
            </div>
          ))}
        </div>
      </div>

      {/* The provider's reply is a row in the document list above, not a
          panel repeated underneath it. The route out of this screen is
          "Check and proceed" on the New Bill. */}
      {/* Figma 817:4455 puts this directly under Provider Response once the
          provider's adjusted bill has arrived. "Check and proceed" is what
          takes the customer to the bill comparison. */}
      {(adjustedBillDoc || correctedBillReady) && (
        <div className="mt-6 rounded-2xl bg-white p-6 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm font-semibold uppercase tracking-wide text-primary-700">{t("case.newBill")}</p>
            <span className="text-sm font-medium text-primary-600">{t("case.received")}</span>
            <button
              type="button"
              onClick={() => setView("savings")}
              className="rounded-full bg-primary-600 px-6 py-2.5 text-sm font-semibold text-white hover:bg-primary-700"
            >
              {t("case.checkAndProceed")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
