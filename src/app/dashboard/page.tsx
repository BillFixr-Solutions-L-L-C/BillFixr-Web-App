"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import WelcomeBanner from "@/components/dashboard/WelcomeBanner";
import DashboardStats from "@/components/dashboard/DashboardStats";
import TextStepper from "@/components/dashboard/TextStepper";
import Modal from "@/components/dashboard/Modal";
import PaymentForm from "@/components/dashboard/PaymentForm";
import FlowCard from "@/components/dashboard/FlowCard";
import BillPreview from "@/components/dashboard/BillPreview";
import { createClient } from "@/lib/supabase/client";
import { pollPaymentStatus } from "@/lib/pollPaymentStatus";
import { stepAfterPayment } from "@/lib/postPaymentStep";
import { prepareBillFile } from "@/lib/billUpload";
import CaseInformationStep, { type CaseInformation } from "@/components/dashboard/CaseInformationStep";
import LiveProgressSteps, { type ProgressStage } from "@/components/dashboard/LiveProgressSteps";
import { useT } from "@/lib/i18n/client";
import AuthorizationStep from "@/components/dashboard/AuthorizationStep";
import TableScroller from "@/components/TableScroller";
import LegalTranslationNotice from "@/components/legal/LegalTranslationNotice";
import { requestScan, SCAN_MESSAGES } from "@/lib/scanRequest";

const SCANNING_STAGES: readonly ProgressStage[] = [
  { label: "Loading extracted bill data...", afterMs: 0 },
  { label: "Scanning charges for billing errors...", afterMs: 1_200 },
  { label: "Finding disputable claims & savings...", afterMs: 2_800 },
  { label: "Preparing your analysis report...", afterMs: 5_000 },
];

const EMPTY_CASE_INFORMATION: CaseInformation = {
  clientName: "",
  email: "",
  address: "",
  clientHospitalNumber: "",
  hospitalName: "",
  billingManagerEmail: "",
  hospitalAddress: "",
  supportEmail: "",
  billingPhone: "",
};

type Stage =
  | "upload"
  | "terms"
  | "uploading"
  | "uploaded"
  | "information"
  | "ready"
  // The patient signs the authorisation that lets us act for them
  // BEFORE the fee is taken. Somebody who will not sign cannot be
  // represented, and finding that out after charging them is the wrong
  // order. src/lib/startNegotiation.ts refuses to start without it, so
  // this step is how it comes to exist rather than a formality.
  | "authorization"
  | "feePrompt"
  | "payment"
  | "scanning"
  | "negotiating";

const emptyStats = {
  billsAnalyzed: "0",
  savingsFound: "$0",
  errorsDetected: "0",
  appealsGenerated: "0",
};

// There is no `finalStats` constant any more, deliberately.
//
// It used to be { billsAnalyzed: "1", savingsFound: "$2,345",
// errorsDetected: "2", appealsGenerated: "1" } and was shown verbatim the
// moment a bill reached the negotiating stage. On the first real run
// through this flow (2026-11-11) the analysis found **$0.00** of savings
// and the screen told the customer $2,345. The provider column beside it
// read "Crown health..." while the bill was from North Valley Hospital.
//
// A placeholder that only appears on an empty screen is a placeholder. One
// that appears on top of a real analysed bill, in the same shape as the
// real answer, is the product lying to someone who has paid. The numbers
// below come from the analysis response instead.
function formatMoney(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });
}

// A real 0 and a missing value are different things and must not collapse
// into the same display: "$0" means the analysis found nothing to save,
// "—" means nobody has worked it out.
function numberOrNull(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export default function DashboardHome() {
  const t = useT();
  const [stage, setStage] = useState<Stage>("upload");
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [billId, setBillId] = useState<string | null>(null);
  const [uploadedAt, setUploadedAt] = useState<string | null>(null);
  const [caseId, setCaseId] = useState<string | null>(null);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [intentId, setIntentId] = useState<string | null>(null);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [confirmingPayment, setConfirmingPayment] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [preparingFile, setPreparingFile] = useState(false);
  const [caseInformation, setCaseInformation] = useState<CaseInformation>(EMPTY_CASE_INFORMATION);
  const [dragActive, setDragActive] = useState(false);

  const fileName = pendingFile?.name ?? "";
  // Dropping is only meaningful on the empty upload step — not while a
  // file is already being prepared or the flow has moved on.
  const canDrop = stage === "upload" && !preparingFile;

  // Shared by the file picker and by dropping onto the dashed box.
  async function handleFiles(files: File[]) {
    if (files.length === 0) return;
    setUploadError(null);
    setPreparingFile(true);
    try {
      const prepared = await prepareBillFile(files);
      setPendingFile(prepared);
      setStage("terms");
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "That file couldn't be used.");
    } finally {
      setPreparingFile(false);
    }
  }

  // Object URLs for the thumbnails the information step shows. Derived
  // rather than stored, with the effect only revoking the previous URL so
  // a re-upload doesn't leak the last file's blob.
  const filePreviews = useMemo(
    () => (pendingFile?.type.startsWith("image/") ? [URL.createObjectURL(pendingFile)] : []),
    [pendingFile],
  );
  useEffect(() => () => filePreviews.forEach((url) => URL.revokeObjectURL(url)), [filePreviews]);

  useEffect(() => {
    if (stage === "uploaded") {
      const t = setTimeout(() => setStage("information"), 1200);
      return () => clearTimeout(t);
    }
  }, [stage]);

  // What this customer has actually been through, across every case.
  //
  // These four tiles used to be derived purely from the upload in front
  // of them, so they read 0 / $0 / 0 / 0 on every visit that was not
  // mid-scan -- including for someone with three analysed bills and a
  // dispute running. The first thing they saw after logging in was a
  // claim that nothing had ever happened.
  //
  // Read from `cases`, which is the same source Active Case and
  // Completed Case count from, so the three screens cannot disagree
  // about how many bills a customer has had analysed.
  const [lifetime, setLifetime] = useState(emptyStats);

  const loadLifetimeStats = useCallback(async () => {
    const supabase = createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return null;

    const [{ data: rows }, { count: appeals }] = await Promise.all([
      // Only the two small numeric columns: `appeal_letter_text` is a
      // whole letter and there may be several.
      supabase.from("cases").select("errors_detected, savings_found").eq("user_id", user.id),
      supabase
        .from("cases")
        .select("id", { count: "exact", head: true })
        .eq("user_id", user.id)
        .not("appeal_letter_text", "is", null),
    ]);

    const cases = rows ?? [];
    const analysed = cases.filter((c) => c.errors_detected !== null);
    const savings = cases.reduce((sum, c) => sum + Number(c.savings_found ?? 0), 0);
    const errors = analysed.reduce((sum, c) => sum + Number(c.errors_detected ?? 0), 0);

    return {
      billsAnalyzed: String(analysed.length),
      savingsFound: `$${savings.toLocaleString()}`,
      errorsDetected: String(errors),
      appealsGenerated: String(appeals ?? 0),
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const loaded = await loadLifetimeStats();
      if (!cancelled && loaded) setLifetime(loaded);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadLifetimeStats]);

  async function handleAgree() {
    setStage("uploading");
    setUploadError(null);

    if (!pendingFile) return;

    const supabase = createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      setUploadError("You need to be logged in to upload a bill.");
      setStage("upload");
      return;
    }

    const path = `${user.id}/${Date.now()}-${pendingFile.name}`;
    const { error: uploadErr } = await supabase.storage.from("bills").upload(path, pendingFile);
    if (uploadErr) {
      setUploadError(uploadErr.message);
      setStage("upload");
      return;
    }

    const { data: billRow, error: insertErr } = await supabase
      .from("bills")
      .insert({
        user_id: user.id,
        filename: pendingFile.name,
        storage_url: path,
        status: "uploaded",
      })
      .select("id, uploaded_at")
      .single();
    if (insertErr) {
      setUploadError(insertErr.message);
      setStage("upload");
      return;
    }

    // Personal Information starts from what we already know about the
    // customer; Hospital Information starts blank and the AI fills
    // whatever the customer leaves empty when it reads the bill.
    const { data: profile } = await supabase
      .from("profiles")
      .select("name, email, address, client_hospital_number")
      .eq("id", user.id)
      .single();
    setCaseInformation({
      ...EMPTY_CASE_INFORMATION,
      clientName: profile?.name ?? "",
      email: profile?.email ?? user.email ?? "",
      address: profile?.address ?? "",
      clientHospitalNumber: profile?.client_hospital_number ?? "",
    });

    setBillId(billRow.id);
    setUploadedAt(billRow.uploaded_at);
    setStage("uploaded");
  }

  async function handleProceedToPayment() {
    setPaymentError(null);
    if (!billId) return;

    const res = await fetch("/api/payments/create-intent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "commitment_fee", billId }),
    });
    const body = await res.json();
    if (!res.ok || !body.clientSecret) {
      setPaymentError(body?.error ?? "Failed to start payment. Please try again.");
      return;
    }
    setClientSecret(body.clientSecret);
    setIntentId(body.intentId);
    setStage("payment");
  }

  // stripe.confirmPayment() resolving without an error only means the card
  // was accepted for processing — the real confirmation (and the actual
  // case creation) happens server-side via the Stripe webhook, which is
  // the only place this app trusts a payment as genuinely completed. Poll
  // until that lands rather than creating the case here client-side.
  async function handlePaymentConfirmed() {
    setConfirmingPayment(true);
    setPaymentError(null);
    if (!intentId) {
      setConfirmingPayment(false);
      return;
    }

    const result = await pollPaymentStatus(intentId);
    setConfirmingPayment(false);

    // The poll already carries the case id — GET /api/payments/status
    // returns it off the same `payment_records` row it reads the status
    // from — so it is taken from there rather than racing the webhook with
    // a second query. The `cases` lookup remains only as a fallback for a
    // payment marked paid before the webhook learned to link the case.
    let fallbackCaseId: string | null = null;
    if (result.status === "paid" && !result.caseId) {
      const supabase = createClient();
      const { data: caseRow } = await supabase.from("cases").select("id").eq("bill_id", billId).maybeSingle();
      fallbackCaseId = caseRow?.id ?? null;
    }

    // The decision — including the refusal to enter a stage that cannot
    // progress — lives in src/lib/postPaymentStep.ts, where it can be
    // tested without rendering this page.
    const step = stepAfterPayment(result, fallbackCaseId);
    if (!step.proceed) {
      setPaymentError(step.message);
      return;
    }

    setCaseId(step.caseId);
    setStage("scanning");
  }

  // Runs automatically as soon as the scanning stage is reached — this
  // used to be gated behind a manually-clicked "(dev) run AI analysis"
  // button, which meant a real user had no actual way to trigger it (the
  // scan just sat at a static "40%" forever). The AI service call itself
  // can genuinely take a while, so this shows an honest in-progress state
  // rather than a fake percentage, and a real error/retry state if it
  // fails instead of silently advancing anyway. `scanStartedRef` (not
  // state) guards against double-firing so the effect body never calls
  // setState synchronously — every setState here happens after the first
  // `await`, i.e. genuinely async from React's perspective.
  const scanStartedRef = useRef<string | null>(null);

  // What the analysis actually found, straight from the route's response.
  // Null until it has answered, so the cards can say "—" rather than a
  // number nobody computed.
  const [analysis, setAnalysis] = useState<{
    errorsDetected: number | null;
    savingsFound: number | null;
    lineItems?: {
      lineId?: string;
      date: string;
      cptCode?: string;
      description: string;
      billed: string;
      status: string | null;
      flagged?: boolean;
      severity?: string | null;
    }[];
  } | null>(null);
  const [letterStatus, setLetterStatus] = useState<"idle" | "drafting" | "ready">("idle");

  // useCallback because it now reads the lifetime stats, which is itself
  // memoised — that makes runScan a reactive value, so the effect below
  // has to depend on it rather than silently closing over an old copy.
  const runScan = useCallback(async function runScan(forCaseId: string) {
    // Decouple LLM letter drafting (`skipLetter: true`) from the scan spinner
    // so deterministic audit results and line items appear in seconds while the
    // dispute letter drafts in the background.
    // Every way this can fail ends at the error state rather than at the
    // spinner -- see src/lib/scanRequest.ts, which is where that is
    // decided and tested.
    const outcome = await requestScan(forCaseId, { skipLetter: true });
    if (!outcome.ok) {
      setScanError(outcome.message);
      scanStartedRef.current = null;
      return;
    }
    const analysisBody = outcome.body;

    // The scan no longer starts the negotiation, so there is nothing to
    // confirm here any more. It reads the bill and stops; the dispute
    // goes out when the customer presses Proceed on the analysis, which
    // is also what makes the Re-scan beside it reachable. This used to
    // refuse to advance unless the engine reported a running
    // negotiation -- correct then, and a check for something that no
    // longer happens in this request now.

    // The route already returns both figures. They were being thrown away
    // and the screen showed a hardcoded $2,345 instead.
    setAnalysis({
      errorsDetected: numberOrNull(analysisBody?.errorsDetected),
      savingsFound: numberOrNull(analysisBody?.savingsFound),
      lineItems: Array.isArray(analysisBody?.lineItems) ? analysisBody.lineItems : undefined,
    });
    // The scan has just written this case's figures, so the tiles above
    // are now a scan out of date.
    const refreshed = await loadLifetimeStats();
    if (refreshed) setLifetime(refreshed);
    setStage("negotiating");

    if (analysisBody?.letterPending) {
      setLetterStatus("drafting");
      void fetch(`/api/dashboard/cases/${forCaseId}/appeal-letter`, { method: "POST" })
        .then((res) => {
          setLetterStatus(res.ok ? "ready" : "idle");
          if (res.ok) {
            void loadLifetimeStats().then((statsAfterLetter) => {
              if (statsAfterLetter) setLifetime(statsAfterLetter);
            });
          }
        })
        .catch(() => {
          setLetterStatus("idle");
        });
    } else {
      setLetterStatus("ready");
    }
  }, [loadLifetimeStats]);

  useEffect(() => {
    if (stage === "scanning" && caseId && scanStartedRef.current !== caseId) {
      scanStartedRef.current = caseId;
      // runScan handles its own request failures. This is the backstop
      // for anything else that can throw inside it -- an unhandled
      // rejection here is invisible, and what the customer gets is a ring
      // that spins for ever.
      runScan(caseId).catch((err) => {
        console.error("The scan failed for case", caseId, err);
        setScanError(SCAN_MESSAGES.unexpected);
        scanStartedRef.current = null;
      });
    }
    // scanStartedRef, not state, is what stops a second run — so adding
    // runScan here cannot start the scan twice.
  }, [stage, caseId, runScan]);

  function handleRetryScan() {
    if (!caseId) return;
    setScanError(null);
    scanStartedRef.current = caseId;
    // Caught here as well as in the effect: Try Again is pressed from the
    // error state, and the one thing it must never do is put the reader
    // back on a spinner that cannot end.
    runScan(caseId).catch((err) => {
      console.error("The scan failed on retry for case", caseId, err);
      setScanError(SCAN_MESSAGES.unexpected);
      scanStartedRef.current = null;
    });
  }

  const hasFile = stage === "scanning" || stage === "negotiating";
  // Always the customer's real totals now, rather than a view of the
  // current upload only. The scan refreshes them as soon as it has
  // written, so the bill just analysed is included rather than being a
  // separate set of numbers that replaces the history on screen.
  const stats = lifetime;

  return (
    <div>
      <WelcomeBanner />
      {stage === "negotiating" && <TextStepper activeStep={2} />}
      <DashboardStats values={stats} />

      {stage === "information" && billId ? (
        <div className="mt-6 rounded-2xl bg-white p-8 shadow-sm">
          <CaseInformationStep
            billId={billId}
            initial={caseInformation}
            previews={filePreviews}
            onContinue={(saved) => {
              if (saved) setCaseInformation(saved);
              setStage("ready");
            }}
          />
        </div>
      ) : hasFile ? (
        stage === "scanning" ? (
          <FlowCard>
            <p className="text-3xl font-bold leading-tight text-[#003322]">
              {t("dash.scanningYour")}
              <br />
              {t("dash.medicalBill")}
            </p>
            <div className="relative mt-6 flex h-28 w-28 items-center justify-center rounded-full border-[8px] border-[#d9d9d9]">
              <div
                className={`absolute inset-0 rounded-full border-[8px] border-transparent border-t-[#0f7545] border-r-[#0f7545] ${
                  scanError ? "" : "animate-spin"
                }`}
              />
            </div>
            {scanError ? (
              <>
                <p className="mt-5 max-w-sm text-base text-danger">{scanError}</p>
                <button
                  type="button"
                  onClick={handleRetryScan}
                  className="mt-4 rounded-full bg-[#0f7545] px-8 py-3 text-base font-semibold text-white hover:opacity-90"
                >
                  {t("dash.tryAgain")}
                </button>
              </>
            ) : (
              <>
                <p className="mt-5 text-base text-[#a6b1bb]">{t("upload.analyzing")}</p>
                <LiveProgressSteps steps={SCANNING_STAGES} />
              </>
            )}
          </FlowCard>
        ) : (
          <div className="mt-4 rounded-2xl bg-white p-5 shadow-sm">
            <div className="flex items-center justify-between border-b border-gray-50 pb-3">
              <div className="flex items-center gap-3">
                <span className="text-accent-500">📄</span>
                <div>
                  <p className="text-sm font-medium text-gray-800">{fileName || "Crown Med Hosp..."}</p>
                  <p className="flex items-center gap-1 text-xs text-gray-400">
                    205kb
                    <span className="text-primary-600">✓ Uploaded</span>
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPreviewOpen(true)}
                className="text-sm font-medium text-primary-600"
              >
                👁 View
              </button>
            </div>

            <TableScroller className="mt-4">
              <table className="w-full min-w-[640px] text-left text-sm">
                <thead>
                  <tr className="bg-primary-50 text-xs font-semibold uppercase tracking-wide text-primary-700">
                    <th className="px-4 py-3">{t("table.bill")}</th>
                    <th className="px-4 py-3">{t("table.provider")}</th>
                    <th className="px-4 py-3">{t("table.uploadDate")}</th>
                    <th className="px-4 py-3">{t("table.status")}</th>
                    <th className="px-4 py-3">{t("table.errors")}</th>
                    <th className="px-4 py-3">{t("table.savings")}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-t border-gray-50">
                    <td className="px-4 py-3 text-gray-800">{fileName || "—"}</td>
                    {/* The provider the bill was actually read as, or that
                        the customer typed on the information step. It used
                        to be the literal string "Crown health...", shown
                        next to a real analysed bill from somewhere else. */}
                    <td className="px-4 py-3 text-gray-600">{caseInformation.hospitalName || "—"}</td>
                    <td className="px-4 py-3 text-gray-600">
                      {uploadedAt
                        ? new Date(uploadedAt).toLocaleDateString("en-US", {
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                          })
                        : "—"}
                    </td>
                    <td className="px-4 py-3 font-medium text-accent-600">{t("table.analyzed")}</td>
                    <td className="px-4 py-3 font-medium text-red-500">
                      {analysis?.errorsDetected === null || analysis === null
                        ? "—"
                        : `${analysis.errorsDetected} found`}
                    </td>
                    <td className="px-4 py-3 text-gray-800">{formatMoney(analysis?.savingsFound ?? null)}</td>
                  </tr>
                </tbody>
              </table>
            </TableScroller>

            {analysis?.lineItems && analysis.lineItems.length > 0 && (
              <div className="mt-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-primary-700">{t("analysis.lineItems")}</p>
                  <div className="flex items-center gap-2 text-xs">
                    <span className="rounded-full bg-primary-50 px-3 py-1 font-medium text-primary-700">
                      {analysis.lineItems.length} {analysis.lineItems.length === 1 ? "Item" : "Items"} Extracted
                    </span>
                    <span className="rounded-full bg-danger-bg px-3 py-1 font-medium text-danger">
                      {analysis.lineItems.filter((item) => item.flagged || Boolean(item.status)).length} Flagged
                    </span>
                  </div>
                </div>
                <TableScroller className="mt-3">
                  <table className="w-full min-w-[640px] text-left text-sm">
                    <thead>
                      <tr className="bg-primary-50 text-xs font-semibold uppercase tracking-wide text-primary-700">
                        <th className="px-4 py-2.5">Date</th>
                        <th className="px-4 py-2.5">Code</th>
                        <th className="px-4 py-2.5">{t("analysis.description")}</th>
                        <th className="px-4 py-2.5">{t("analysis.billedAmount")}</th>
                        <th className="px-4 py-2.5">{t("table.status")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {analysis.lineItems.map((item, idx) => {
                        const isFlagged = Boolean(item.flagged || item.status);
                        return (
                          <tr
                            key={item.lineId ?? idx}
                            data-flagged={isFlagged ? "true" : "false"}
                            className={`border-t border-gray-100 ${
                              isFlagged ? "bg-red-50/80 border-l-4 border-l-danger" : ""
                            }`}
                          >
                            <td className="px-4 py-2.5 whitespace-nowrap text-gray-600">{item.date}</td>
                            <td className="px-4 py-2.5 whitespace-nowrap font-mono text-xs text-gray-700">
                              {item.cptCode || "—"}
                            </td>
                            <td className={`px-4 py-2.5 ${isFlagged ? "font-semibold text-gray-900" : "text-gray-800"}`}>
                              {item.description}
                            </td>
                            <td className="px-4 py-2.5 whitespace-nowrap text-gray-800">{item.billed}</td>
                            <td className="px-4 py-2.5">
                              {item.status ? (
                                <span className="inline-block rounded-full bg-danger-bg px-2.5 py-0.5 text-xs font-medium text-danger">
                                  {item.status}
                                </span>
                              ) : (
                                <span className="text-xs text-primary-600">OK</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </TableScroller>
              </div>
            )}

            <div className="mt-5 flex flex-wrap items-center justify-between gap-4 rounded-xl bg-primary-50 px-5 py-4">
              {/* Says what has actually happened. Until 2026-11-18 this
                  read "negotiation has started" and sent the customer to
                  the case screen -- true then, because the scan sent the
                  letter, and a lie now that nothing leaves until Proceed.
                  The link goes to the analysis, which is where Re-scan
                  and Proceed live. */}
              <div>
                <p className="text-sm text-primary-800">
                  {t("dash.analysisReady")}
                </p>
                {letterStatus === "drafting" && (
                  <p className="mt-1 flex items-center gap-2 text-xs text-primary-700">
                    <span
                      aria-hidden="true"
                      className="h-3 w-3 animate-spin rounded-full border-2 border-primary-300 border-t-primary-700"
                    />
                    Drafting your dispute letter in the background...
                  </p>
                )}
                {letterStatus === "ready" && (
                  <p className="mt-1 text-xs font-medium text-[#0f7545]">
                    ✓ Dispute letter ready
                  </p>
                )}
              </div>
              <Link
                href={billId ? `/dashboard/documents/${billId}` : "/dashboard/documents"}
                className="shrink-0 rounded-full bg-primary-600 px-6 py-2.5 text-sm font-semibold text-white hover:bg-primary-700"
              >
                {t("dash.reviewAnalysis")}
              </Link>
            </div>
          </div>
        )
      ) : (
        <div className="mt-6 rounded-2xl bg-white p-6 shadow-sm">
          <div
            onDragOver={(e) => {
              if (!canDrop) return;
              // Without preventDefault the browser just opens the file,
              // and onDrop never fires.
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={(e) => {
              // Ignore the events fired while moving over child elements.
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setDragActive(false);
            }}
            onDrop={(e) => {
              if (!canDrop) return;
              e.preventDefault();
              setDragActive(false);
              handleFiles(Array.from(e.dataTransfer.files));
            }}
            className={`flex min-h-[440px] flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-10 text-center transition ${
              dragActive ? "border-[#0f7545] bg-primary-50" : "border-gray-200"
            }`}
          >
            {stage === "upload" && preparingFile && (
              <div className="flex flex-col items-center">
                <p className="text-2xl font-bold text-[#003322]">{t("upload.preparing")}</p>
                <p className="mt-2 max-w-sm text-base text-[#a6b1bb]">
                  {t("dash.compressing")}
                </p>
              </div>
            )}

            {stage === "upload" && !preparingFile && (
              <label className="flex cursor-pointer flex-col items-center">
                <span className="relative flex h-16 w-16 items-center justify-center rounded-full bg-primary-50">
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path
                      d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9l-5-6Z"
                      stroke="#0f7545"
                      strokeWidth="1.6"
                      strokeLinejoin="round"
                    />
                    <path d="M14 3v6h5" stroke="#0f7545" strokeWidth="1.6" strokeLinejoin="round" />
                  </svg>
                  <span className="absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full bg-[#0f7545] text-xs font-bold text-white">
                    +
                  </span>
                </span>
                <p className="mt-4 text-2xl font-bold text-[#003322]">{t("upload.chooseFile")}</p>
                <p className="mt-2 max-w-sm text-base text-[#a6b1bb]">
                  {/* Three keys because a link sits in the middle of the
                      sentence. Split this way it stayed English through
                      every translation pass: the scanner only reads JSX
                      text that is not broken up by an element, so it
                      never saw this one. */}
                  {t("upload.dropBefore")}{" "}
                  <span className="font-medium text-[#0f7545]">{t("upload.dropLink")}</span>{" "}
                  {t("upload.dropAfter")}
                </p>
                <span className="mt-5 rounded-full bg-[#0f7545] px-8 py-3 text-base font-semibold text-white">
                  {t("upload.cta")}
                </span>
                <input
                  type="file"
                  accept="application/pdf,image/png,image/jpeg"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    // Copy the files out BEFORE clearing the input: the
                    // FileList is live, so resetting value empties the very
                    // list we just grabbed and the upload silently no-ops.
                    // (Clearing it is what lets the same file be picked again.)
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = "";
                    handleFiles(files);
                  }}
                />
              </label>
            )}

            {stage === "upload" && !preparingFile && uploadError && (
              <p className="mt-4 text-sm text-danger">{uploadError}</p>
            )}

            {stage === "uploading" && (
              <div className="flex w-full max-w-sm flex-col items-center">
                <p className="text-2xl font-bold text-[#003322]">{t("dash.fileUploading")}</p>
                <div className="mt-6 h-[8px] w-full rounded-[20px] bg-[#d9d9d9]">
                  <div className="h-[8px] w-[40%] rounded-[20px] bg-[#ebb55d]" />
                </div>
                <p className="mt-4 text-2xl font-bold text-[#003322]">40%</p>
                <p className="mt-2 text-base text-[#a6b1bb]">
                  {t("dash.fileUploadingBody")}
                </p>
              </div>
            )}

            {stage === "uploaded" && (
              <div className="flex flex-col items-center">
                <span className="flex h-16 w-16 items-center justify-center rounded-full bg-[#4bd37b]">
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M5 13l4 4L19 7" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </span>
                <p className="mt-4 max-w-xs text-2xl font-bold leading-tight text-[#003322]">
                  {t("dash.fileUploaded")}
                </p>
                <p className="mt-2 max-w-sm text-base text-[#a6b1bb]">
                  {t("dash.fileUploadedBody")}
                </p>
              </div>
            )}

            {stage === "ready" && (
              <div className="flex flex-col items-center gap-3">
                <p className="text-2xl font-bold text-[#003322]">{t("dash.readyForScan")}</p>
                <p className="max-w-sm text-base text-[#a6b1bb]">
                  {t("upload.readyBody")}
                </p>
                <button
                  type="button"
                  onClick={() => setStage("authorization")}
                  className="mt-1 rounded-full bg-[#0f7545] px-8 py-3 text-base font-semibold text-white hover:opacity-90"
                >
                  {t("upload.scanNow")}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {stage === "terms" && (
        <Modal>
          <p className="text-sm leading-relaxed text-gray-600">
            {t("upload.termsP1Before")} <strong>{t("upload.termsP1Bold")}</strong>{" "}
            {t("upload.termsP1After")}
          </p>
          <p className="mt-4 text-sm leading-relaxed text-gray-600">{t("upload.termsP2")}</p>
          <p className="mt-4 text-sm leading-relaxed text-gray-600">{t("upload.termsP3")}</p>
          <p className="mt-4 text-sm leading-relaxed text-gray-600">{t("upload.termsP4")}</p>
          {/* Same disclaimer as the four legal pages: this is the text the
              customer is agreeing to before we write to their provider, so
              the Spanish says which version governs. */}
          <LegalTranslationNotice />
          <button
            type="button"
            onClick={handleAgree}
            className="mx-auto mt-8 block rounded-full bg-[#0f7545] px-10 py-3.5 text-sm font-semibold text-white hover:opacity-90"
          >
            {t("upload.agree")}
          </button>
        </Modal>
      )}

      {stage === "authorization" && billId && (
        <Modal onClose={() => setStage("ready")}>
          <AuthorizationStep billId={billId} onSigned={() => setStage("feePrompt")} />
        </Modal>
      )}

      {stage === "feePrompt" && (
        <Modal onClose={() => setStage("ready")}>
          <p className="text-center text-2xl font-bold leading-snug text-[#003322]">
            {t("pay.feePrompt")}
          </p>
          {paymentError && <p className="mt-4 text-center text-sm text-danger">{paymentError}</p>}
          <button
            type="button"
            onClick={handleProceedToPayment}
            className="mx-auto mt-8 block rounded-full bg-[#0f7545] px-10 py-3.5 text-sm font-semibold text-white hover:opacity-90"
          >
            {t("pay.proceed")}
          </button>
        </Modal>
      )}

      {stage === "payment" && (
        <Modal onClose={() => setStage("feePrompt")}>
          {clientSecret ? (
            <>
              <PaymentForm
                clientSecret={clientSecret}
                lineItems={[{ label: t("pay.commitmentFee"), value: "$5" }]}
                total="$5"
                onSuccess={handlePaymentConfirmed}
              />
              {confirmingPayment && (
                <p className="mt-3 text-center text-sm text-gray-500">{t("pay.confirming")}</p>
              )}
              {paymentError && <p className="mt-3 text-center text-sm text-danger">{paymentError}</p>}
            </>
          ) : (
            <p className="py-10 text-center text-sm text-gray-400">{t("dash.loadingPaymentForm")}</p>
          )}
        </Modal>
      )}

      {previewOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="relative max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-6 shadow-xl">
            <button
              type="button"
              onClick={() => setPreviewOpen(false)}
              aria-label={t("common.close")}
              className="absolute right-4 top-4 text-gray-400 hover:text-gray-600"
            >
              ✕
            </button>
            <p className="mb-4 text-sm font-semibold text-gray-800">{fileName || "Your bill"}</p>
            <BillPreview
              src={filePreviews[0] ?? null}
              isImage={pendingFile?.type.startsWith("image/") ?? false}
              fileName={fileName}
            />
          </div>
        </div>
      )}
    </div>
  );
}
