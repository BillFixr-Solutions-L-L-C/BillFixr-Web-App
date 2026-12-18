"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useT } from "@/lib/i18n/client";
import TableScroller from "@/components/TableScroller";

export type CompletedCaseRow = {
  id: string;
  filename: string;
  provider: string;
  uploadedAt: string | null;
  appealLetterSent: boolean;
  savings: number | null;
};

function formatDate(value: string | null) {
  if (!value) return "—";
  return new Date(value).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function formatSavings(value: number | null) {
  if (value == null) return "—";
  return value.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
}

export default function CompletedCasesTable({ rows }: { rows: CompletedCaseRow[] }) {
  const router = useRouter();
  const t = useT();
  if (rows.length === 0) {
    return (
      <div className="rounded-2xl bg-white p-6 shadow-sm">
        <p className="py-6 text-center text-sm text-gray-400">
          {t("completed.empty")}
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-2xl bg-white p-6 shadow-sm">
      <TableScroller>
        <table className="w-full min-w-[720px] text-left text-sm">
          <thead>
            <tr className="bg-primary-50 text-xs font-semibold uppercase tracking-wide text-primary-700">
              <th className="px-4 py-3">{t("table.bill")}</th>
              <th className="px-4 py-3">{t("table.provider")}</th>
              <th className="px-4 py-3">{t("table.uploadDate")}</th>
              <th className="px-4 py-3">{t("completed.appealLetter")}</th>
              <th className="px-4 py-3">{t("table.status")}</th>
              <th className="px-4 py-3">{t("completed.proposedSavings")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              // The whole row opens the case, not just the filename.
              // Reported 2026-12-18: "clicking is only working if I move
              // the cursor on the bill.pdf" -- which was exactly true, the
              // link wrapped the contents of the first cell and the other
              // five were plain text.
              //
              // The Link below stays, and is still the real control: it is
              // what a keyboard reaches and what a screen reader
              // announces, and it is what gives middle-click and
              // "open in new tab". This handler is the mouse affordance on
              // top of it, which is why the row is not given a role or a
              // tabindex -- there would be two things to tab to, both
              // going to the same place.
              <tr
                key={row.id}
                onClick={() => {
                  // Not while the reader is selecting text. Without this,
                  // dragging across a provider name to copy it navigates
                  // away the moment the mouse comes up.
                  if (window.getSelection()?.toString()) return;
                  router.push(`/dashboard/completed/${row.id}`);
                }}
                className="cursor-pointer border-t border-gray-50 hover:bg-gray-50"
              >
                <td className="px-4 py-3">
                  <Link href={`/dashboard/completed/${row.id}`} className="flex items-center gap-2 text-gray-800">
                    <span className="text-accent-500">📄</span>
                    <span className="max-w-[180px] truncate">{row.filename}</span>
                  </Link>
                </td>
                <td className="px-4 py-3 text-gray-600">{row.provider}</td>
                <td className="px-4 py-3 text-gray-600">{formatDate(row.uploadedAt)}</td>
                <td className="px-4 py-3 text-primary-600">{row.appealLetterSent ? "Sent" : "—"}</td>
                <td className="px-4 py-3 font-medium text-primary-600">{t("completed.completed")}</td>
                <td className="px-4 py-3 text-gray-800">{formatSavings(row.savings)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroller>
    </div>
  );
}
