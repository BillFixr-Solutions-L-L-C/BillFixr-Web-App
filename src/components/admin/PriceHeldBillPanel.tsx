"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

const money = (value: number) => value.toLocaleString("en-US", { style: "currency", currency: "USD" });

// The provider's bill is here and the engine could not read what it now
// asks for. The customer cannot open it or pay for it until someone says.
export default function PriceHeldBillPanel({
  caseId,
  patientBalance,
  canPrice,
  repeat = false,
}: {
  caseId: string;
  /** What the client owed before the dispute. */
  patientBalance: number;
  canPrice: boolean;
  /** The engine took it for the old bill sent again. */
  repeat?: boolean;
}) {
  const router = useRouter();
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const entered = Number(amount);
  const valid = amount.trim() !== "" && Number.isFinite(entered) && entered >= 0;
  const saving = Math.round((patientBalance - entered) * 100) / 100;

  async function submit(value: number | null) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch(`/api/admin/cases/${caseId}/negotiation/price-bill`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: value }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setError(body?.error ?? "Failed to record the amount.");
      } else if (body?.outcome === "held") {
        setMessage("The balance still could not be read. Open the bill and enter it below.");
      } else {
        router.refresh();
      }
    } catch {
      setError("Failed to record the amount.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-2xl border-2 border-accent-600 bg-white p-5 shadow-sm">
      <h2 className="font-serif text-lg font-bold text-gray-900">
        {repeat ? "The provider sent the old bill again" : "New bill needs an amount"}
      </h2>
      <p className="mt-1 text-sm text-gray-600">
        {repeat
          ? `It shows the same balance, ${money(patientBalance)}, so the client was told and it was not added to their case. Its pages are under Case Documents. If it is a new bill after all, enter its balance.`
          : `The provider sent a bill and its balance could not be read automatically. The client cannot open it until this is done. Its pages are under Case Documents. The client owed ${money(patientBalance)} before the dispute.`}
      </p>

      <label
        htmlFor="held-bill-amount"
        className="mt-4 block text-xs font-semibold uppercase tracking-wide text-gray-500"
      >
        Balance shown on the new bill
      </label>
      <div className="mt-1 flex items-center gap-2">
        <span className="text-sm text-gray-500">$</span>
        <input
          id="held-bill-amount"
          type="number"
          min="0"
          step="0.01"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className="w-40 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-900 focus:border-primary-500 focus:outline-none"
        />
      </div>
      {valid && (
        <p className="mt-2 text-sm text-gray-600">
          {saving > 0
            ? `Client saves ${money(saving)}. The success fee is a share of that.`
            : saving === 0
              ? repeat
                ? "That is the balance already on record."
                : "That is the old bill again. The client will not be given it, and we will write back to the provider for a corrected one."
              : "That is more than before, so the client can open the bill without paying a fee."}
        </p>
      )}

      <div className="mt-4 flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => submit(entered)}
          disabled={!canPrice || !valid || busy || (repeat && saving === 0)}
          className="rounded-full bg-primary-600 px-6 py-2.5 text-sm font-semibold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? "Working…" : "Confirm balance"}
        </button>
        {!repeat && (
          <button
            type="button"
            onClick={() => submit(null)}
            disabled={!canPrice || busy}
            className="rounded-full border border-primary-600 px-6 py-2.5 text-sm font-semibold text-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Read the bill again
          </button>
        )}
      </div>
      {!canPrice && (
        <p className="mt-2 text-xs text-gray-500">
          You do not have full access to the negotiation domain, so you cannot set the amount.
        </p>
      )}
      {message && <p className="mt-3 text-sm text-amber-700">{message}</p>}
      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
    </div>
  );
}
