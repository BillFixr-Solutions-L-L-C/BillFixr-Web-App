"use client";

import { useEffect, useState } from "react";

import LegalTranslationNotice from "@/components/legal/LegalTranslationNotice";
import { useT } from "@/lib/i18n/client";

// Where the patient actually authorises us.
//
// Every dispute letter this product sends signs off "Authorized
// Representative on behalf of <patient>", and until this existed nothing
// stood behind that sentence: the engine could render a HIPAA form, but
// it was an unexecuted template, so it was never attached and a provider
// who asked for the authorisation was told only that we were obtaining
// it.
//
// It sits before the commitment fee deliberately. A customer who will not
// sign cannot be represented, and taking their money first and finding
// that out afterwards is the wrong order.
//
// The document is composed on the server and shown here as it will be
// stored; this component sends back only the typed name, the date of
// birth and the agreement. It never sends the text, because then the text
// would be the browser's to choose.

type Loaded =
  | { state: "loading" }
  | { state: "missing" }
  | { state: "failed" }
  | { state: "ready"; preview: string; patientName: string };

export default function AuthorizationStep({
  billId,
  onSigned,
}: {
  billId: string;
  onSigned: () => void;
}) {
  const t = useT();
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [fullName, setFullName] = useState("");
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(`/api/dashboard/bills/${billId}/hipaa-authorization`);
        const body = await response.json().catch(() => null);
        if (cancelled) return;
        if (response.status === 409) {
          setLoaded({ state: "missing" });
          return;
        }
        if (!response.ok || !body) {
          setLoaded({ state: "failed" });
          return;
        }
        // Already signed — for instance a reload after signing. Nothing
        // to sign twice.
        if (body.signed) {
          onSigned();
          return;
        }
        setLoaded({ state: "ready", preview: body.preview ?? "", patientName: body.patientName ?? "" });
        setFullName(body.patientName ?? "");
      } catch {
        if (!cancelled) setLoaded({ state: "failed" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [billId, onSigned]);

  async function handleSign() {
    setSigning(true);
    setError(null);
    try {
      const response = await fetch(`/api/dashboard/bills/${billId}/hipaa-authorization`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ patientName: fullName.trim(), dateOfBirth, agreed }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.signed) {
        setError(body?.error ?? t("hipaa.error"));
        return;
      }
      onSigned();
    } catch {
      setError(t("hipaa.error"));
    } finally {
      setSigning(false);
    }
  }

  if (loaded.state === "loading") {
    return <p className="py-10 text-center text-sm text-gray-400">{t("common.loading")}</p>;
  }
  if (loaded.state === "missing") {
    return <p className="py-10 text-center text-sm text-danger">{t("hipaa.missingInfo")}</p>;
  }
  if (loaded.state === "failed") {
    return <p className="py-10 text-center text-sm text-danger">{t("hipaa.error")}</p>;
  }

  // All three, and no default: an authorisation signed by a checkbox
  // alone, or with somebody else's name already in the box, is not one.
  const complete = agreed && fullName.trim().length >= 2 && dateOfBirth !== "";

  return (
    <div>
      <h2 className="text-center text-2xl font-bold leading-snug text-[#003322]">{t("hipaa.title")}</h2>
      <p className="mt-3 text-sm leading-relaxed text-gray-600">{t("hipaa.intro")}</p>

      <p className="mt-6 text-xs font-semibold uppercase tracking-wide text-gray-500">
        {t("hipaa.documentLabel")}
      </p>
      <div
        data-testid="authorization-document"
        className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap rounded-xl border border-gray-200 bg-gray-50 p-4 text-xs leading-relaxed text-gray-700"
      >
        {loaded.preview}
      </div>
      {/* The authorisation is an English legal instrument sent to a US
          billing office, so the same notice the legal pages carry. */}
      <LegalTranslationNotice />

      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="hipaa-name" className="text-sm text-gray-600">
            {t("hipaa.fullName")}
          </label>
          <input
            id="hipaa-name"
            type="text"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
          />
          <p className="mt-1 text-xs text-gray-400">{t("hipaa.fullNameHint")}</p>
        </div>
        <div>
          <label htmlFor="hipaa-dob" className="text-sm text-gray-600">
            {t("hipaa.dob")}
          </label>
          <input
            id="hipaa-dob"
            type="date"
            value={dateOfBirth}
            onChange={(e) => setDateOfBirth(e.target.value)}
            className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
          />
          <p className="mt-1 text-xs text-gray-400">{t("hipaa.dobHint")}</p>
        </div>
      </div>

      <label className="mt-5 flex items-start gap-3 text-sm leading-relaxed text-gray-600">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(e) => setAgreed(e.target.checked)}
          className="mt-1 h-4 w-4 shrink-0"
        />
        <span>{t("hipaa.agree")}</span>
      </label>

      {error && <p className="mt-4 text-center text-sm text-danger">{error}</p>}

      <button
        type="button"
        disabled={!complete || signing}
        onClick={handleSign}
        className="mx-auto mt-7 block rounded-full bg-[#0f7545] px-10 py-3.5 text-sm font-semibold text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
      >
        {signing ? t("hipaa.signing") : t("hipaa.submit")}
      </button>
    </div>
  );
}
