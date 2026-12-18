import { loadNegotiation } from "@/lib/caseEngineLetters";
import { engineLetters } from "@/lib/negotiationDocuments";
import { buildLetterPdf } from "@/lib/letterPdf";

/**
 * One letter the engine sent, as a PDF.
 *
 * Shared by the customer's route and the admin's because the only thing
 * that differs between them is the watermark and who is allowed to ask.
 * The lookup must not: a letter either went out on this case or it did
 * not, and the two screens must never disagree about that.
 *
 * Returns null when the message is not a sent letter on this negotiation
 * -- an id from someone else's case, a draft, or an inbound reply -- so
 * both callers answer 404 the same way.
 */
export async function renderEngineLetter(
  negotiationId: string | null,
  messageId: string,
  watermark: string | null,
): Promise<{ bytes: Uint8Array; filename: string } | null> {
  const negotiation = await loadNegotiation(negotiationId);
  if (!negotiation) return null;

  // Found through engineLetters() rather than by scanning `messages`
  // directly: that function is what decides a message is a letter at all,
  // and serving a PDF for something the document list would not show is
  // the same bug in the other direction.
  const letter = engineLetters(negotiation).find((l) => l.id === messageId);
  if (!letter) return null;

  const message = negotiation?.messages.find((m) => m.id === messageId);
  const body = message?.content_markdown?.trim();
  if (!body) return null;

  const bytes = await buildLetterPdf(body, watermark);
  return {
    bytes,
    filename: `${letter.label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${messageId.slice(0, 8)}.pdf`,
  };
}

export function engineLetterResponseHeaders(filename: string, asAttachment: boolean) {
  return {
    "Content-Type": "application/pdf",
    "Content-Disposition": `${asAttachment ? "attachment" : "inline"}; filename="${filename}"`,
    // The engine is the only store of these letters, and it is on a free
    // Render instance with no disk -- a cached copy could outlive the
    // record it was made from.
    "Cache-Control": "private, no-store",
  };
}
