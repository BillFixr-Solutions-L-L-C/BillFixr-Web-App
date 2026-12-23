import type { Language } from "@/lib/language";

// Why a case was closed.
//
// Reported 2026-12-21: "Reason of closing this case to move it to
// complete can't be only one, there are other reasons why the admin may
// need to close a case."
//
// Two of these already existed as whole code paths of their own --
// non-response and provider-disputed -- because each ends the
// negotiation differently and tells the customer a different story about
// their provider. They stay separate and are listed here only so the
// reason recorded on the case is drawn from one vocabulary.
//
// The rest are administrative: the case stops for a reason that is not
// about what the provider did. They share one path, because what the
// customer needs to know differs by a sentence, not by a story.
//
// None of them charges a success fee. The fee is a share of a reduction
// and an administrative close means we did not deliver one -- confirmed
// with the user on 2026-12-22. See docs/FEES.md.

export const CASE_CLOSE_REASONS = [
  "provider_no_response",
  "provider_disputed",
  "client_withdrew",
  "duplicate_case",
  "bill_already_settled",
  "insurance_reprocessed",
  "out_of_scope",
  "client_unreachable",
  "provider_unreachable",
  "other",
] as const;

export type CaseCloseReason = (typeof CASE_CLOSE_REASONS)[number];

/**
 * The reasons an admin closes by hand from the case screen, in the order
 * they are offered.
 *
 * The two provider outcomes are NOT here: they have their own panels,
 * their own guards and their own emails, and offering them in this list
 * would let an admin tell a client their provider refused the dispute
 * without anything checking whether the provider ever spoke.
 */
export const ADMINISTRATIVE_CLOSE_REASONS = [
  "client_withdrew",
  "duplicate_case",
  "bill_already_settled",
  "insurance_reprocessed",
  "out_of_scope",
  "client_unreachable",
  // Asked for 2026-12-23. Distinct from provider_no_response, which is
  // a provider who was reached and said nothing: this one is a provider
  // we could not reach at all -- the billing address bounced, or no
  // billing contact could be found for them. The difference matters to
  // the customer, because a letter that never arrived is not a refusal,
  // and it matters to us, because it is our problem and not theirs.
  //
  // It is administrative rather than a provider verdict for the same
  // reason: nothing was heard FROM the provider, so there is no verdict
  // to report.
  "provider_unreachable",
  "other",
] as const satisfies readonly CaseCloseReason[];

export type AdministrativeCloseReason = (typeof ADMINISTRATIVE_CLOSE_REASONS)[number];

type ReasonCopy = {
  /** What the admin picks from. Not shown to the customer. */
  adminLabel: string;
  /** The one sentence the customer is told, in their own language. It
   *  has to stand on its own: it is followed by the shared tail about
   *  owing nothing and where the file is, and nothing else. */
  clientLine: Record<Language, string>;
  /** Whether the admin must type something. True only where the label
   *  alone says nothing about what happened. */
  requiresNote: boolean;
};

const COPY: Record<AdministrativeCloseReason, ReasonCopy> = {
  client_withdrew: {
    adminLabel: "Client asked us to stop",
    clientLine: {
      en: "You asked us to stop work on this case, so we have closed it.",
      es: "Nos pidió que detuviéramos el trabajo en este caso, así que lo hemos cerrado.",
    },
    requiresNote: false,
  },
  duplicate_case: {
    adminLabel: "Duplicate of another case",
    clientLine: {
      en: "This case covered a bill we are already disputing under another case, so we have closed the duplicate. The original is still open on your dashboard.",
      es: "Este caso cubría una factura que ya estamos disputando en otro caso, así que hemos cerrado el duplicado. El original sigue abierto en su panel.",
    },
    requiresNote: false,
  },
  bill_already_settled: {
    adminLabel: "Bill already settled or paid directly",
    clientLine: {
      en: "This bill has already been settled with your provider, so there is nothing left for us to dispute and we have closed the case.",
      es: "Esta factura ya se ha saldado con su proveedor, así que no queda nada que disputar y hemos cerrado el caso.",
    },
    requiresNote: false,
  },
  insurance_reprocessed: {
    adminLabel: "Insurance reprocessed the claim",
    clientLine: {
      en: "Your insurer reprocessed this claim, which replaces the bill we were disputing. We have closed the case. If the new bill still looks wrong, you can start a fresh case with it.",
      es: "Su aseguradora reprocesó esta reclamación, lo que sustituye a la factura que disputábamos. Hemos cerrado el caso. Si la nueva factura sigue pareciendo incorrecta, puede iniciar un caso nuevo con ella.",
    },
    requiresNote: false,
  },
  out_of_scope: {
    adminLabel: "Not a bill we can dispute",
    clientLine: {
      en: "After looking at this one properly, it is not a bill we are able to dispute. We have closed the case.",
      es: "Tras revisarla a fondo, no es una factura que podamos disputar. Hemos cerrado el caso.",
    },
    requiresNote: true,
  },
  client_unreachable: {
    adminLabel: "Client unreachable",
    clientLine: {
      en: "We needed something from you to carry on with this case and could not reach you, so we have closed it. You are welcome to start it again whenever suits you.",
      es: "Necesitábamos algo de su parte para continuar con este caso y no pudimos localizarle, así que lo hemos cerrado. Puede volver a iniciarlo cuando le convenga.",
    },
    requiresNote: false,
  },
  provider_unreachable: {
    adminLabel: "Provider unreachable",
    clientLine: {
      en: "We contacted your provider's billing office through every channel we had for them and followed up more than once, but they did not respond, so we have closed this case. This is not a decision by them about your bill. If you can give us a different billing contact for them, you are welcome to start the case again.",
      es: "Contactamos con la oficina de facturación de su proveedor por todos los canales de los que disponíamos y les dimos seguimiento más de una vez, pero no respondieron, así que hemos cerrado este caso. Esto no es una decisión suya sobre su factura. Si puede facilitarnos otro contacto de facturación para ellos, puede volver a iniciar el caso.",
    },
    // The sentence says we tried every channel we had, so the note is
    // the record of which ones those were. It is also what the next
    // person to pick this provider up starts from.
    requiresNote: true,
  },
  other: {
    adminLabel: "Other",
    clientLine: {
      en: "We have closed this case.",
      es: "Hemos cerrado este caso.",
    },
    // The label says nothing on its own, so the case file would record
    // "other" and no more. The note is the only account of what happened.
    requiresNote: true,
  },
};

export function isAdministrativeCloseReason(value: unknown): value is AdministrativeCloseReason {
  return typeof value === "string" && (ADMINISTRATIVE_CLOSE_REASONS as readonly string[]).includes(value);
}

export function closeReasonAdminLabel(reason: AdministrativeCloseReason): string {
  return COPY[reason].adminLabel;
}

export function closeReasonRequiresNote(reason: AdministrativeCloseReason): boolean {
  return COPY[reason].requiresNote;
}

export function closeReasonClientLine(reason: AdministrativeCloseReason, language: Language): string {
  return COPY[reason].clientLine[language];
}

/** Every administrative reason, shaped for a <select>. */
export function administrativeCloseOptions(): { value: AdministrativeCloseReason; label: string; requiresNote: boolean }[] {
  return ADMINISTRATIVE_CLOSE_REASONS.map((value) => ({
    value,
    label: COPY[value].adminLabel,
    requiresNote: COPY[value].requiresNote,
  }));
}
