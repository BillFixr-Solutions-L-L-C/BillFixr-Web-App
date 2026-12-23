import { describe, expect, it, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  closeAsProviderDisputed: vi.fn(),
  sendEmail: vi.fn(),
  notifyCustomer: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/lib/automation-engine", () => ({ closeAsProviderDisputed: h.closeAsProviderDisputed }));
vi.mock("@/lib/email", () => ({ sendEmail: h.sendEmail }));
vi.mock("@/lib/customerNotifications", () => ({ notifyCustomer: h.notifyCustomer }));

import { closeCaseAsDisputed } from "./closeDisputed";

const CASE = { id: "c1", user_id: "u1", status: "awaiting_response", negotiation_id: "n1" };

function admin() {
  return {
    from: (table: string) => {
      if (table === "cases") {
        return {
          update: (patch: Record<string, unknown>) => {
            h.update(patch);
            return {
              eq: () => ({ eq: () => ({ select: async () => ({ data: [{ id: "c1" }], error: null }) }) }),
            };
          },
        };
      }
      return {
        select: () => ({
          eq: () => ({
            single: async () => ({ data: { email: "qa@example.com", communication_language: "en" } }),
          }),
        }),
      };
    },
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.closeAsProviderDisputed.mockResolvedValue({ status: "CLOSED_PROVIDER_DISPUTED" });
  h.sendEmail.mockResolvedValue(undefined);
  h.notifyCustomer.mockResolvedValue(undefined);
});

describe("closeCaseAsDisputed", () => {
  // The status is the whole point of this ending existing separately.
  // `closed_no_errors` carries the customer-facing copy "Closed — no
  // errors were found, so no fee was charged" and had no writer until
  // now; plain `closed` is the silence ending and reads as "nobody
  // replied" everywhere it is shown.
  it("writes closed_no_errors, not the silence ending", async () => {
    await closeCaseAsDisputed(admin(), CASE);
    // The reason as well as the status. The two endings used to be told
    // apart by the status alone, which stopped being enough once an
    // administrative close started writing `closed` too.
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "closed_no_errors", closed_reason: "provider_disputed" }),
    );
  });

  it("closes the engine's side before touching ours", async () => {
    h.closeAsProviderDisputed.mockRejectedValue(new Error("engine down"));
    await expect(closeCaseAsDisputed(admin(), CASE)).rejects.toThrow("engine down");
    // Nothing local changed, so this can simply be tried again. Closing
    // our side first would leave a case we call finished against a
    // negotiation still running.
    expect(h.update).not.toHaveBeenCalled();
  });

  it("sends the customer to the completed folder, where their files now are", async () => {
    await closeCaseAsDisputed(admin(), CASE);
    const html = h.sendEmail.mock.calls[0][0].html as string;
    expect(html).toContain("/dashboard/completed");
  });

  it("passes the admin's reason to the engine for the case record", async () => {
    await closeCaseAsDisputed(admin(), CASE, "Third refusal, no new argument");
    expect(h.closeAsProviderDisputed).toHaveBeenCalledWith("n1", "Third refusal, no new argument");
  });
});
