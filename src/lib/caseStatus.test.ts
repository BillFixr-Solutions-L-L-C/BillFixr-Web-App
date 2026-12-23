import { describe, expect, it } from "vitest";
import {
  COMPLETED_STATUSES,
  NOTHING_OWED_STATUSES,
  isCaseCompleted,
  isPendingReview,
  nothingIsOwed,
} from "./caseStatus";

describe("isCaseCompleted", () => {
  it.each(["resolved", "paid", "closed", "closed_no_errors"])("treats %s as completed", (status) => {
    expect(isCaseCompleted(status)).toBe(true);
  });

  it.each(["uploaded", "scanning", "analyzed", "letter_sent", "awaiting_response", "response_received", "payment_pending"])(
    "does not treat %s as completed",
    (status) => {
      expect(isCaseCompleted(status)).toBe(false);
    },
  );
});

describe("isPendingReview", () => {
  it.each(["uploaded", "scanning", "analyzed"])("treats %s as pending review", (status) => {
    expect(isPendingReview(status)).toBe(true);
  });

  it.each(["resolved", "paid", "closed", "awaiting_response"])("does not treat %s as pending review", (status) => {
    expect(isPendingReview(status)).toBe(false);
  });

  it("never overlaps with completed statuses", () => {
    const completed = ["resolved", "paid", "closed", "closed_no_errors"];
    const pending = ["uploaded", "scanning", "analyzed"];
    for (const status of completed) {
      expect(isPendingReview(status)).toBe(false);
    }
    for (const status of pending) {
      expect(isCaseCompleted(status)).toBe(false);
    }
  });
});

// Two predicates over the same list, and the gap between them is the
// point. `resolved` is "finished" and still owes the success fee, so
// anything that decides what a customer may take away has to read the
// second one.
describe("nothingIsOwed", () => {
  it("is false for a resolved case, which has not paid yet", () => {
    // resolved -> payment_pending -> paid -> closed. The reduction is
    // agreed here and the fee has not been charged.
    expect(isCaseCompleted("resolved")).toBe(true);
    expect(nothingIsOwed("resolved")).toBe(false);
  });

  it("is true once the fee is paid", () => {
    expect(nothingIsOwed("paid")).toBe(true);
  });

  it("is true for the endings that charge no fee at all", () => {
    expect(nothingIsOwed("closed")).toBe(true);
    expect(nothingIsOwed("closed_no_errors")).toBe(true);
  });

  it("is false for every status that is not finished", () => {
    for (const status of ["uploaded", "scanning", "analyzed", "awaiting_response", "payment_pending"]) {
      expect(nothingIsOwed(status)).toBe(false);
    }
  });

  it("never admits a status the completed list rejects", () => {
    // It is a subset by construction. One that drifted outside would
    // release documents on a case that is still running.
    for (const status of NOTHING_OWED_STATUSES) {
      expect(isCaseCompleted(status)).toBe(true);
    }
    expect(NOTHING_OWED_STATUSES.length).toBeLessThan(COMPLETED_STATUSES.length);
  });
});
