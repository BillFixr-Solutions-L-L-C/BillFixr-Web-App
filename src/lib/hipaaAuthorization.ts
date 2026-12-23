// The patient's written authorisation to act as their representative.
//
// Until this existed, every dispute letter this product sent signed off
// "Authorized Representative on behalf of: <patient>" with nothing behind
// it. The engine could render a HIPAA form, but it was an unexecuted
// template -- it printed "Signed: <name> (Electronically signed &
// verified)" and a literal "Date: Current Date" -- so it was never
// attached to anything, and a provider who asked for authorisation was
// told we were obtaining it (see the engine's
// build_authorisation_request_answer_markdown).
//
// This is where it is actually obtained. The text is composed on the
// server from the bill and the profile, shown to the customer, and
// composed again from the same function when they sign, so what is stored
// is necessarily what they read. The client sends only their typed name,
// their date of birth and their agreement; it never sends the text.

export type AuthorizationSubject = {
  patientName: string;
  dateOfBirth: string;
  providerName: string;
  accountNumber: string;
};

export type SignedAuthorization = AuthorizationSubject & {
  /** When they signed, ISO-8601. */
  signedAt: string;
};

/** US-style, which is how a US billing office reads a date of birth. */
export function formatDateOfBirth(iso: string): string {
  const [year, month, day] = iso.split("-");
  return `${month}/${day}/${year}`;
}

function formatSignedAt(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

// A date of birth, not a date. Anyone alive is older than this file's
// oldest plausible birth year and was born before today.
export function isUsableDateOfBirth(value: string, now = new Date()): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  // Round-trips only for a real calendar date: 2025-02-30 does not.
  if (parsed.toISOString().slice(0, 10) !== value) return false;
  // Compared as calendar dates, not instants: today's date parses to
  // midnight, which is earlier than any time of day you check it at, so
  // an instant comparison quietly accepts a patient born this morning.
  if (value >= now.toISOString().slice(0, 10)) return false;
  return parsed.getUTCFullYear() >= 1900;
}

/** The body of the authorisation, with no signature block. */
export function authorizationBody(subject: AuthorizationSubject): string {
  const { patientName, dateOfBirth, providerName, accountNumber } = subject;
  return `# DESIGNATION OF AUTHORIZED REPRESENTATIVE & HIPAA RELEASE OF INFORMATION
**(Pursuant to 45 C.F.R. § 164.508 and State Patient Privacy Laws)**

**1. PATIENT IDENTIFICATION:**
- **Patient Name:** ${patientName}
- **Date of Birth:** ${formatDateOfBirth(dateOfBirth)}
- **Provider / Facility:** ${providerName}
- **Account / Medical Record Number:** ${accountNumber}

**2. APPOINTMENT OF AUTHORIZED ADVOCATE:**
I, **${patientName}**, hereby designate **BillFixr Patient Financial Advocacy Services** and its authorized agents as my designated personal representative for the sole purpose of reviewing, auditing, disputing, and negotiating the financial and billing records associated with Account #${accountNumber}.

**3. SCOPE OF AUTHORIZED DISCLOSURE:**
This authorization permits ${providerName} to release and discuss with my designated representative all itemized billing statements, UB-04 / CMS-1500 claim forms, payment histories, chargemaster line-item descriptions, and financial assistance applications. This authorization does **not** grant access to psychotherapy notes or substance abuse records.

**4. REVOCATION & EXPIRATION:**
This authorization remains valid for one (1) year from the date of execution or until written revocation is provided to the billing office. A photocopy or electronic reproduction of this authorization shall be considered as valid as the original.`;
}

/**
 * The executed authorisation: the body, plus a signature block that
 * states what actually happened.
 *
 * The old template asserted "(Electronically signed & verified)" of a
 * form nobody had signed. This says who typed the name, and when, and
 * nothing else -- an electronic signature under 45 C.F.R. § 164.508 is
 * worth exactly the record behind it.
 */
export function signedAuthorizationText(signed: SignedAuthorization): string {
  return `${authorizationBody(signed)}

**ELECTRONIC SIGNATURE:**
Signed: **${signed.patientName}**
Date of signature: ${formatSignedAt(signed.signedAt)}
Signed electronically by the patient through BillFixr, who typed their full legal name and date of birth and affirmed this authorization. A record of this signature, including its timestamp, is retained and available to ${signed.providerName} on request.`;
}

/** What the customer reads before signing. */
export function authorizationPreview(subject: AuthorizationSubject): string {
  return `${authorizationBody(subject)}

**ELECTRONIC SIGNATURE:**
By typing your full legal name and date of birth below and selecting "I authorize", you sign this authorization electronically. Your signature is recorded with the date and time, and a copy is sent to ${subject.providerName} with your dispute.`;
}
