"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  administrativeCloseOptions,
  type AdministrativeCloseReason,
} from "@/lib/caseCloseReasons";

// Closing a case for a reason that is not a verdict on the provider.
//
// Reported 2026-12-21: "Reason of closing this case to move it to
// complete can't be only one, there are other reasons why the admin may
// need to close a case."
//
// The third close panel, and the only one with a chooser. Its two
// siblings each state one ending and guard on the provider having
// behaved a particular way, so neither has anything to pick: the panel
// IS the reason. Here the reason varies and the situation does not, so
// it is one panel with a list.
//
// The two provider verdicts are deliberately absent from that list. They
// have their own panels and their own guards, and offering them here
// would let someone tell a client their provider refused the dispute
// without anything checking whether the provider ever spoke.
export default function CloseCasePanel({
  caseId,
  canClose,
}: {
  caseId: string;
  canClose: boolean;
}) {
  const router = useRouter();
  const options = administrativeCloseOptions();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<AdministrativeCloseReason | "">("");
  const [note, setNote] = useState("");
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [closed, setClosed] = useState(false);
  const [autopilotLeftRunning, setAutopilotLeftRunning] = useState(false);

  const chosen = options.find((o) => o.value === reason) ?? null;
  const noteMissing = Boolean(chosen?.requiresNote) && !note.trim();

  async function close() {
    if (!reason) return;
    setClosing(true);
    setError(null);

    const res = await fetch(`/api/admin/cases/${caseId}/close`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason, ...(note.trim() ? { note: note.trim() } : {}) }),
    });

    setClosing(false);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setError(body?.error ?? "Failed to close the case.");
      return;
    }
    const body = await res.json().catch(() => null);
    // The case is closed either way; this is the one thing about the
    // outcome a person may still need to act on.
    setAutopilotLeftRunning(body?.autopilotStopped === false);
    setClosed(true);
    router.refresh();
  }

  if (closed) {
    return (
      <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
        <h2 className="font-serif text-lg font-bold text-gray-900">Case closed</h2>
        <p className="mt-2 text-sm text-gray-600">
          The case is closed, no success fee has been charged, and the client has been told why. Their
          files are in their completed cases.
        </p>
        {autopilotLeftRunning && (
          <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <span className="font-semibold">The negotiation service could not be reached.</span> The case
            is closed on our side, but autopilot may still be answering this provider. Check it, or close
            the negotiation again once the service is back.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
      <h2 className="font-serif text-lg font-bold text-gray-900">Close this case</h2>
      <p className="mt-1 text-sm text-gray-600">
        For a case that is ending for a reason other than what the provider did — the client asked us to
        stop, it duplicates another case, the bill is already settled. It charges no success fee, emails
        the client the reason, and moves the case and its files into their completed cases.
      </p>

      {open ? (
        <>
          <label
            htmlFor="close-reason"
            className="mt-4 block text-xs font-semibold uppercase tracking-wide text-gray-500"
          >
            Reason
          </label>
          <select
            id="close-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value as AdministrativeCloseReason | "")}
            className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-800 focus:border-primary-500 focus:outline-none"
          >
            <option value="">Choose a reason…</option>
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>

          <label
            htmlFor="close-note"
            className="mt-4 block text-xs font-semibold uppercase tracking-wide text-gray-500"
          >
            {chosen?.requiresNote ? "Note (required)" : "Note (optional)"}
          </label>
          <textarea
            id="close-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            maxLength={1000}
            placeholder="e.g. duplicate of case 4821, same account number and date of service"
            className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-800 focus:border-primary-500 focus:outline-none"
          />
          {/* Said plainly, because it is the one thing people assume
              otherwise: the note is for the team. */}
          <p className="mt-1 text-xs text-gray-500">
            Kept on the case file for the team. The client is sent the reason&apos;s own wording, never
            this note.
          </p>

          <div className="mt-3 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={close}
              disabled={closing || !reason || noteMissing}
              className="rounded-full bg-gray-900 px-6 py-2.5 text-sm font-semibold text-white hover:bg-black disabled:cursor-not-allowed disabled:opacity-50"
            >
              {closing ? "Closing…" : "Close the case"}
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              disabled={closing}
              className="rounded-full border border-gray-200 px-6 py-2.5 text-sm font-semibold text-gray-600 hover:bg-gray-50"
            >
              Cancel
            </button>
          </div>
          {noteMissing && (
            <p className="mt-2 text-xs text-gray-500">
              This reason needs a note — on its own it records nothing about what happened.
            </p>
          )}
          <p className="mt-2 text-xs text-gray-500">
            This emails the client. It cannot be undone from here.
          </p>
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={() => setOpen(true)}
            disabled={!canClose}
            className="mt-4 rounded-full border border-gray-300 px-6 py-2.5 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Close for another reason
          </button>
          {!canClose && (
            <p className="mt-2 text-xs text-gray-500">
              You do not have full access to the negotiation domain, so you cannot close a case.
            </p>
          )}
        </>
      )}

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
    </div>
  );
}
