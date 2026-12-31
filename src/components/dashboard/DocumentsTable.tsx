"use client";

import { useState } from "react";
import Link from "next/link";
import DocumentViewer from "./DocumentViewer";
import { useT } from "@/lib/i18n/client";
import TableScroller from "@/components/TableScroller";

export type DocumentRow = {
  key: string;
  label: string;
  /** The real filename, under the label. The label says what the document
   *  is; this says which file it is, which matters once there are two. */
  sublabel?: string | null;
  provider: string;
  date: string | null;
  previewUrl: string | null;
  href: string | null;
  /** Whether the case this belongs to is paid for. Left out, it is not. */
  paid?: boolean;
};

function formatDate(value: string | null) {
  if (!value) return "—";
  return new Date(value).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export default function DocumentsTable({ rows }: { rows: DocumentRow[] }) {
  const t = useT();
  const [viewing, setViewing] = useState<DocumentRow | null>(null);

  if (rows.length === 0) {
    return (
      <div className="rounded-2xl bg-white p-10 text-center text-sm text-gray-500 shadow-sm">
        {t("docs.empty")}
      </div>
    );
  }

  return (
    <TableScroller className="rounded-2xl bg-white shadow-sm">
      <table className="w-full min-w-[560px] text-left text-sm">
        <thead>
          <tr className="bg-primary-50 text-xs font-semibold uppercase tracking-wide text-primary-700">
            <th className="px-4 py-3">{t("docs.document")}</th>
            <th className="px-4 py-3">{t("table.provider")}</th>
            <th className="px-4 py-3">{t("docs.date")}</th>
            <th className="px-4 py-3" />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className="border-t border-gray-50 hover:bg-gray-50">
              <td className="px-4 py-3">
                <span className="flex items-center gap-2 text-gray-800">
                  <span className="text-accent-500">📄</span>
                  <span>
                    {row.label}
                    {row.sublabel && (
                      <span className="block break-all text-xs font-normal text-gray-400">{row.sublabel}</span>
                    )}
                  </span>
                </span>
              </td>
              <td className="px-4 py-3 text-gray-600">{row.provider}</td>
              <td className="px-4 py-3 text-gray-600">{formatDate(row.date)}</td>
              <td className="px-4 py-3 text-right">
                {row.href ? (
                  <Link href={row.href} className="text-sm font-medium text-primary-600 hover:text-primary-700">
                    {t("docs.view")}
                  </Link>
                ) : row.previewUrl ? (
                  // Opens over this page. A row whose `href` is set still
                  // navigates: that one goes to the analysis of the
                  // document, which is a page, not a file.
                  <button
                    type="button"
                    onClick={() => setViewing(row)}
                    className="text-sm font-medium text-primary-600 hover:text-primary-700"
                  >
                    {t("docs.view")}
                  </button>
                ) : (
                  <span className="text-sm text-gray-300">{t("docs.view")}</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {viewing?.previewUrl && (
        <DocumentViewer
          title={viewing.label}
          url={viewing.previewUrl}
          newTab={viewing.paid === true}
          onClose={() => setViewing(null)}
        />
      )}
    </TableScroller>
  );
}
