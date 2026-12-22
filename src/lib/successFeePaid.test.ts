import { describe, expect, it, vi } from "vitest";
import { isSuccessFeePaid } from "./successFeePaid";
import type { SupabaseClient } from "@supabase/supabase-js";

// Records the filters so the test can assert WHICH rows were asked for.
// A query that matched any payment on the case, or a success fee in any
// state, would pass a bare "returns true" test while unlocking the
// corrected bill on an unpaid case.
function clientReturning(result: { data: unknown; error: unknown }) {
  const eq = vi.fn();
  const filters: Record<string, unknown> = {};
  const builder = {
    select: vi.fn(() => builder),
    eq: (col: string, val: unknown) => {
      filters[col] = val;
      eq(col, val);
      return builder;
    },
    limit: vi.fn(async () => result),
  };
  const from = vi.fn(() => builder);
  return { client: { from } as unknown as SupabaseClient, filters, from };
}

describe("isSuccessFeePaid", () => {
  it("is true when a paid success fee exists for the case", async () => {
    const { client, filters, from } = clientReturning({ data: [{ id: "pay-1" }], error: null });
    await expect(isSuccessFeePaid(client, "case-1")).resolves.toBe(true);
    expect(from).toHaveBeenCalledWith("payment_records");
    expect(filters).toEqual({ case_id: "case-1", type: "success_fee", status: "paid" });
  });

  it("is false when there is no such payment", async () => {
    const { client } = clientReturning({ data: [], error: null });
    await expect(isSuccessFeePaid(client, "case-1")).resolves.toBe(false);
  });

  it("is false when the read fails", async () => {
    // Treating an error as "probably fine" would hand over the one
    // document the business is paid for whenever the database hiccups.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = clientReturning({ data: null, error: { message: "boom" } });
    await expect(isSuccessFeePaid(client, "case-1")).resolves.toBe(false);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("is false when the rows come back null without an error", async () => {
    const { client } = clientReturning({ data: null, error: null });
    await expect(isSuccessFeePaid(client, "case-1")).resolves.toBe(false);
  });
});
