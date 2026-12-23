import { describe, expect, it } from "vitest";
import {
  ADMINISTRATIVE_CLOSE_REASONS,
  CASE_CLOSE_REASONS,
  administrativeCloseOptions,
  closeReasonAdminLabel,
  closeReasonClientLine,
  closeReasonRequiresNote,
  isAdministrativeCloseReason,
} from "./caseCloseReasons";
import { SUPPORTED_LANGUAGES } from "./language";

describe("the close reason vocabulary", () => {
  it("keeps the two provider verdicts out of the admin list", () => {
    // They have their own panels, their own guards and their own emails.
    // Offering them here would let someone tell a client their provider
    // refused the dispute without anything checking the provider ever
    // spoke, or that they ignored it when they had replied.
    expect(ADMINISTRATIVE_CLOSE_REASONS).not.toContain("provider_no_response");
    expect(ADMINISTRATIVE_CLOSE_REASONS).not.toContain("provider_disputed");
    expect(isAdministrativeCloseReason("provider_disputed")).toBe(false);
    expect(isAdministrativeCloseReason("provider_no_response")).toBe(false);
  });

  it("still records both of them in the shared vocabulary", () => {
    // The column holds one set of slugs whoever wrote it, so a count of
    // "why do cases close" can be taken across all of them.
    expect(CASE_CLOSE_REASONS).toContain("provider_no_response");
    expect(CASE_CLOSE_REASONS).toContain("provider_disputed");
    for (const reason of ADMINISTRATIVE_CLOSE_REASONS) {
      expect(CASE_CLOSE_REASONS).toContain(reason);
    }
  });

  it("offers a provider we could not reach, which is not a provider who refused", () => {
    // Asked for 2026-12-23. Without it the only honest options were
    // "Other" and provider_no_response, and the second one tells the
    // customer their provider ignored the dispute -- which is a claim
    // about the provider's conduct, on a letter that never arrived.
    expect(ADMINISTRATIVE_CLOSE_REASONS).toContain("provider_unreachable");
    expect(isAdministrativeCloseReason("provider_unreachable")).toBe(true);

    const line = closeReasonClientLine("provider_unreachable", "en");
    expect(line).toContain("not able to reach");
    // It must not read as a verdict on the bill.
    for (const verdict of ["refused", "rejected", "disputed", "denied", "ignored"]) {
      expect(line.toLowerCase()).not.toContain(verdict);
    }
  });

  it("makes the admin say what was tried before closing for unreachable", () => {
    // The label says the letters did not arrive; it does not say which
    // address was tried or how it failed, and that is the only thing the
    // next person to pick this provider up can start from.
    expect(closeReasonRequiresNote("provider_unreachable")).toBe(true);
  });

  it("rejects anything it does not know", () => {
    expect(isAdministrativeCloseReason("because_i_said_so")).toBe(false);
    expect(isAdministrativeCloseReason("")).toBe(false);
    expect(isAdministrativeCloseReason(7)).toBe(false);
    expect(isAdministrativeCloseReason(null)).toBe(false);
  });

  it("has a client sentence in every language we write to customers in", () => {
    // A missing one would send a customer an email whose only
    // explanatory sentence is the word "undefined".
    for (const reason of ADMINISTRATIVE_CLOSE_REASONS) {
      for (const language of SUPPORTED_LANGUAGES) {
        const line = closeReasonClientLine(reason, language);
        expect(typeof line).toBe("string");
        expect(line.trim().length).toBeGreaterThan(20);
      }
    }
  });

  it("never puts the internal slug in front of a customer", () => {
    for (const reason of ADMINISTRATIVE_CLOSE_REASONS) {
      for (const language of SUPPORTED_LANGUAGES) {
        expect(closeReasonClientLine(reason, language)).not.toContain(reason);
      }
    }
  });

  it("demands a note exactly where the label explains nothing", () => {
    // "Other" on its own records nothing about what happened, and
    // "not a bill we can dispute" is a judgement that needs its grounds.
    expect(closeReasonRequiresNote("other")).toBe(true);
    expect(closeReasonRequiresNote("out_of_scope")).toBe(true);
    expect(closeReasonRequiresNote("duplicate_case")).toBe(false);
    expect(closeReasonRequiresNote("client_withdrew")).toBe(false);
  });

  it("offers every reason to the admin, labelled and in order", () => {
    const options = administrativeCloseOptions();
    expect(options.map((o) => o.value)).toEqual([...ADMINISTRATIVE_CLOSE_REASONS]);
    for (const option of options) {
      expect(option.label).toBe(closeReasonAdminLabel(option.value));
      expect(option.label.trim()).not.toBe("");
      expect(option.requiresNote).toBe(closeReasonRequiresNote(option.value));
    }
  });
});
