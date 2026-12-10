"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

export default function FallbackDispatchPanel({
  caseId,
  defaultAddress,
  canDispatch,
}: {
  caseId: string;
  defaultAddress?: string | null;
  canDispatch: boolean;
}) {
  const router = useRouter();
  const [channel, setChannel] = useState<"certified_mail" | "efax">("certified_mail");
  const [faxNumber, setFaxNumber] = useState("");
  const [mailingAddress, setMailingAddress] = useState(defaultAddress ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentInfo, setSentInfo] = useState<string | null>(null);

  const canSubmit =
    canDispatch &&
    !sending &&
    (channel === "efax" ? Boolean(faxNumber.trim()) : Boolean(mailingAddress.trim()));

  async function submit() {
    setSending(true);
    setError(null);
    setSentInfo(null);
    const res = await fetch(`/api/admin/cases/${caseId}/negotiation/dispatch-fallback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channel,
        faxNumber: channel === "efax" ? faxNumber : undefined,
        mailingAddress: channel === "certified_mail" ? mailingAddress : undefined,
      }),
    }).catch(() => null);
    setSending(false);
    const body = await res?.json().catch(() => null);
    if (!res?.ok) {
      setError(body?.error ?? "Could not send via fallback channel.");
      return;
    }
    setSentInfo(
      channel === "efax"
        ? `Dispatched via e-Fax to ${faxNumber.trim()}.`
        : `Dispatched via Certified Mail to ${mailingAddress.trim()}.`,
    );
    router.refresh();
  }

  return (
    <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
      <h2 className="font-serif text-lg font-bold text-gray-900">Fallback Dispatch (Fax / Mail)</h2>
      <p className="mt-1 text-sm text-gray-600">
        Send the dispute packet via Certified Mail or e-Fax when the provider&apos;s billing email bounces or goes unanswered.
      </p>

      <div className="mt-4 flex gap-2">
        <button
          type="button"
          onClick={() => setChannel("certified_mail")}
          className={`rounded-full px-3 py-1.5 text-xs font-semibold ${
            channel === "certified_mail"
              ? "bg-primary-600 text-white"
              : "border border-gray-200 text-gray-600 hover:bg-gray-50"
          }`}
        >
          Certified Mail
        </button>
        <button
          type="button"
          onClick={() => setChannel("efax")}
          className={`rounded-full px-3 py-1.5 text-xs font-semibold ${
            channel === "efax"
              ? "bg-primary-600 text-white"
              : "border border-gray-200 text-gray-600 hover:bg-gray-50"
          }`}
        >
          e-Fax
        </button>
      </div>

      {channel === "efax" ? (
        <div className="mt-3">
          <label htmlFor="fallback-fax" className="block text-xs font-semibold uppercase tracking-wide text-gray-500">
            Hospital Billing Fax Number
          </label>
          <input
            id="fallback-fax"
            type="text"
            value={faxNumber}
            onChange={(e) => setFaxNumber(e.target.value)}
            placeholder="+16155550199"
            className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-900 focus:border-primary-500 focus:outline-none"
          />
        </div>
      ) : (
        <div className="mt-3">
          <label htmlFor="fallback-address" className="block text-xs font-semibold uppercase tracking-wide text-gray-500">
            Hospital Billing Mailing Address
          </label>
          <textarea
            id="fallback-address"
            rows={2}
            value={mailingAddress}
            onChange={(e) => setMailingAddress(e.target.value)}
            placeholder="Billing Department, 100 Hospital Dr, Nashville, TN 37208"
            className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-900 focus:border-primary-500 focus:outline-none"
          />
        </div>
      )}

      {error && <p className="mt-2 text-xs text-danger">{error}</p>}
      {sentInfo && <p className="mt-2 text-xs text-primary-700">{sentInfo}</p>}

      <button
        type="button"
        onClick={submit}
        disabled={!canSubmit}
        className="mt-4 w-full rounded-full bg-primary-600 px-5 py-2 text-xs font-semibold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {sending ? "Dispatching..." : channel === "efax" ? "Send via e-Fax" : "Send via Certified Mail"}
      </button>
    </div>
  );
}
