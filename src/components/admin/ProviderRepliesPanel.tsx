import { stripQuotedTail } from "@/lib/quotedEmail";
import type { ProviderReply } from "@/lib/negotiationDocuments";

// What the provider actually wrote.
//
// The admin case screen could say "Provider has responded" -- the banner,
// the status, the close-as-disputed panel all keyed off it -- and show
// nothing at all of the response, because the only provider reply it
// looked for was an uploaded `provider_response` FILE. Replies that
// arrive by email never become files: the engine reads the mailbox, files
// the message, moves the case on, and the text stays in the engine.
//
// The customer has been able to read their own replies since 2026-11-13.
// The team working the case could not. Reported by Segun 2026-12-18:
// "It says provider has responded but the provider response is not
// showing."
//
// Newest first, and in the provider's own words -- untranslated and
// unsummarised. The panel above it is our account of the reply; this is
// the reply.
export default function ProviderRepliesPanel({ replies }: { replies: ProviderReply[] }) {
  if (replies.length === 0) return null;

  return (
    // The id is the target of the "Provider Responses" row in the document
    // list above (providerReplyAnchor on the admin case page). Without it
    // that row pointed at an anchor nothing answered to.
    <div id="provider-replies" className="rounded-2xl bg-white p-6 shadow-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-semibold uppercase tracking-wide text-primary-700">Provider Replies</p>
        <span className="text-xs text-gray-400">
          {replies.length} {replies.length === 1 ? "message" : "messages"}
        </span>
      </div>
      <p className="mt-1 text-xs text-gray-400">
        As received on the negotiation thread. Newest first.
      </p>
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
          {reply.subject && <p className="mt-1 text-sm font-medium text-gray-900">{reply.subject}</p>}
          <p className="mt-2 whitespace-pre-wrap break-words text-sm text-gray-800">
            {stripQuotedTail(reply.body)}
          </p>
          {/* How the engine read it, shown under the words rather than in
              place of them: an admin deciding whether to close a case as
              disputed needs to see both, and needs to be able to tell
              that the classification is ours and the text is theirs. */}
          {(reply.category || reply.recommendedAction) && (
            <p className="mt-2 text-xs text-gray-400">
              {reply.category ? `Read as: ${reply.category}` : null}
              {reply.category && reply.recommendedAction ? " · " : null}
              {reply.recommendedAction}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
