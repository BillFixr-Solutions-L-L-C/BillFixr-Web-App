import { stripQuotedTail } from "@/lib/quotedEmail";
import type { ProviderReply } from "@/lib/negotiationDocuments";

// The provider's own words, on a case the customer is reading.
//
// The Active Case screen has shown these since 2026-11-13. A COMPLETED
// case did not, and its "Provider Responses" row said "Not available
// yet" -- so the finished record of a case told the customer their
// provider never answered, on a case that only ended BECAUSE they
// answered (2026-12-18).
//
// `id` is what the document row above links to.
export default function ProviderReplyCard({
  replies,
  id = "provider-reply",
  heading,
  note,
}: {
  replies: ProviderReply[];
  id?: string;
  heading: string;
  note?: string;
}) {
  if (replies.length === 0) return null;

  return (
    <div id={id} className="mb-6 rounded-2xl bg-white p-6 shadow-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-semibold uppercase tracking-wide text-primary-700">{heading}</p>
        <span className="text-sm font-medium text-primary-600">
          {replies.length > 1 ? `${replies.length} messages` : "Received"}
        </span>
      </div>
      {note && <p className="mt-1 text-xs text-gray-400">{note}</p>}
      {replies.map((reply) => (
        <div key={reply.id} className="mt-4 border-t border-gray-50 pt-4 first:mt-3 first:border-0 first:pt-0">
          <p className="text-xs text-gray-400">
            {new Date(reply.receivedAt).toLocaleString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
              hour: "numeric",
              minute: "2-digit",
            })}
            {reply.from ? ` · ${reply.from}` : ""}
          </p>
          <p className="mt-2 whitespace-pre-wrap break-words text-sm text-gray-800">
            {stripQuotedTail(reply.body)}
          </p>
        </div>
      ))}
    </div>
  );
}
