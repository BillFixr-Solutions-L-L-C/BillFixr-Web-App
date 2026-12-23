import { describe, expect, it } from "vitest";
import {
  authorizationBody,
  authorizationPreview,
  formatDateOfBirth,
  isUsableDateOfBirth,
  signedAuthorizationText,
} from "./hipaaAuthorization";

const SUBJECT = {
  patientName: "Jordan Taylor",
  dateOfBirth: "1984-03-02",
  providerName: "North Valley Hospital",
  accountNumber: "IMG12345",
};

const SIGNED = { ...SUBJECT, signedAt: "2026-12-23T09:30:00.000Z" };

describe("the authorisation document", () => {
  it("names the patient, the provider and the account it covers", () => {
    const body = authorizationBody(SUBJECT);
    expect(body).toContain("Jordan Taylor");
    expect(body).toContain("North Valley Hospital");
    expect(body).toContain("IMG12345");
    expect(body).toContain("45 C.F.R. § 164.508");
  });

  it("carries the date of birth the provider will check it against", () => {
    // The old engine template printed "On File" here, which identifies
    // nobody and is exactly what a billing office uses to refuse.
    expect(authorizationBody(SUBJECT)).toContain("**Date of Birth:** 03/02/1984");
    expect(authorizationBody(SUBJECT)).not.toContain("On File");
  });

  it("limits what it authorises", () => {
    const body = authorizationBody(SUBJECT);
    expect(body).toContain("billing records associated with Account #IMG12345");
    expect(body).toContain("does **not** grant access to psychotherapy notes");
    expect(body).toContain("written revocation");
  });
});

describe("the executed authorisation", () => {
  it("states who signed it and when", () => {
    const text = signedAuthorizationText(SIGNED);
    expect(text).toContain("Signed: **Jordan Taylor**");
    expect(text).toContain("Date of signature: December 23, 2026");
  });

  it("never claims a verification it did not perform", () => {
    // The engine's template used to assert "(Electronically signed &
    // verified)" over a literal "Date: Current Date" on a form nobody
    // had signed. An electronic signature is worth the record behind it,
    // so this says what the record is and stops there.
    const text = signedAuthorizationText(SIGNED);
    expect(text).not.toContain("Electronically signed & verified");
    expect(text).not.toContain("Current Date");
    expect(text).toContain("typed their full legal name and date of birth");
    expect(text).toContain("record of this signature");
  });

  it("is the document plus the signature, not a different document", () => {
    expect(signedAuthorizationText(SIGNED)).toContain(authorizationBody(SUBJECT));
  });
});

describe("what the customer reads before signing", () => {
  it("says what signing will do, and is not itself a signed document", () => {
    const preview = authorizationPreview(SUBJECT);
    expect(preview).toContain('selecting "I authorize"');
    expect(preview).toContain("North Valley Hospital");
    expect(preview).not.toContain("Signed: **");
    expect(preview).not.toContain("Date of signature:");
  });
});

describe("the date of birth", () => {
  it("accepts a real past date", () => {
    expect(isUsableDateOfBirth("1984-03-02")).toBe(true);
  });

  it("refuses a date that is not a date", () => {
    for (const bad of ["", "not-a-date", "02/03/1984", "1984-3-2", "1984-02-30", "1984-13-01"]) {
      expect(isUsableDateOfBirth(bad)).toBe(false);
    }
  });

  it("refuses today and the future", () => {
    const now = new Date("2026-12-23T09:30:00.000Z");
    expect(isUsableDateOfBirth("2026-12-23", now)).toBe(false);
    expect(isUsableDateOfBirth("2027-01-01", now)).toBe(false);
    expect(isUsableDateOfBirth("2026-12-22", now)).toBe(true);
  });

  it("refuses a year nobody alive was born in", () => {
    // A mistyped year is the likely cause, and an authorisation that
    // identifies the patient as born in 0184 identifies nobody.
    expect(isUsableDateOfBirth("1899-12-31")).toBe(false);
    expect(isUsableDateOfBirth("0184-03-02")).toBe(false);
    expect(isUsableDateOfBirth("1900-01-01")).toBe(true);
  });

  it("shows the date the way a US billing office reads one", () => {
    expect(formatDateOfBirth("1984-03-02")).toBe("03/02/1984");
  });
});
