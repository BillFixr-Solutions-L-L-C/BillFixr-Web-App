import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";
import AdminDashboardPage from "./page";

const mock = createSupabaseMock();
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => mock.client }));
vi.mock("@/components/admin/CaseTable", () => ({ default: () => <div data-testid="cases" /> }));

const openAs = async (access: Record<string, string>) => {
  mock.rpc.mockImplementation(async (_fn: string, { p_domain }: { p_domain: string }) => ({
    data: access[p_domain] ?? "none",
    error: null,
  }));
  render(await AdminDashboardPage());
};

beforeEach(() => {
  mock.reset();
  vi.clearAllMocks();
});

describe("the admin home page", () => {
  it("shows a role with neither customers nor payments a message, not zeros", async () => {
    await openAs({ hr: "full" });

    expect(screen.getByText(/doesn't include customer or payment figures/)).toBeInTheDocument();
    expect(screen.queryByText("Total Revenue")).not.toBeInTheDocument();
    expect(mock.from).not.toHaveBeenCalled();
  });

  it("leaves revenue out for a role that cannot see payments", async () => {
    await openAs({ client_data: "full" });

    expect(screen.getByTestId("cases")).toBeInTheDocument();
    expect(screen.queryByText("Total Revenue")).not.toBeInTheDocument();
    expect(screen.queryByText("Pending Payments")).not.toBeInTheDocument();
  });

  it("does not count refunded money as revenue", async () => {
    mock.queueResult("payment_records", {
      data: [
        { amount: 46.42, refunded_amount: 46.42 },
        { amount: 395, refunded_amount: 95 },
        { amount: 5, refunded_amount: 0 },
      ],
      error: null,
    });
    await openAs({ finance: "full" });

    expect(screen.getByText("Total Revenue").parentElement).toHaveTextContent("$305.00");
  });

  it("shows both to a role that has both", async () => {
    await openAs({ client_data: "full", finance: "full" });

    expect(screen.getByTestId("cases")).toBeInTheDocument();
    expect(screen.getByText("Total Revenue")).toBeInTheDocument();
    // Placeholder figures that were never measured.
    expect(screen.queryByText(/98%|High-Priority|No automation pipeline/)).not.toBeInTheDocument();
  });
});
