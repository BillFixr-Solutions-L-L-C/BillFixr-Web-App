import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";
import AdminCaseAnalysisPage from "./page";

const mock = createSupabaseMock();
const adminMock = createSupabaseMock();
const getDomainAccess = vi.fn();
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => mock.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => adminMock.client }));
vi.mock("@/lib/domainAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domainAccess")>()),
  getDomainAccess: (...a: unknown[]) => getDomainAccess(...a),
}));
vi.mock("@/lib/billDocuments", () => ({
  getBillDocuments: async () => [{ id: "bill-1", filename: "bill.png", previewUrl: null, downloadUrl: null }],
}));
let props: Record<string, unknown> | null = null;
vi.mock("@/components/dashboard/DocumentAnalysisClient", () => ({
  default: (received: Record<string, unknown>) => {
    props = received;
    return <div data-testid="analysis" />;
  },
}));

const open = async () => render(await AdminCaseAnalysisPage({ params: Promise.resolve({ id: "case-1" }) }));

beforeEach(() => {
  mock.reset();
  adminMock.reset();
  vi.clearAllMocks();
  props = null;
  mock.getUser.mockResolvedValue({ data: { user: { id: "admin-1" } } });
});

describe("the analysis, opened from an admin case", () => {
  it("shows it read-only, with the way back to the admin case", async () => {
    getDomainAccess.mockResolvedValue("full");
    mock.queueResult("cases", { data: { bill_id: "bill-1" }, error: null });
    adminMock.queueResult("bills", {
      data: { id: "bill-1", filename: "bill.png", status: "analyzed", analysis_result: { analysisSummary: "Two issues." } },
      error: null,
    });
    adminMock.queueResult("cases", { data: { id: "case-1", status: "analyzed" }, error: null });

    await open();

    expect(screen.getByTestId("analysis")).toBeInTheDocument();
    expect(props).toMatchObject({
      atDecisionPoint: false,
      headerEditBillId: null,
      backTo: { href: "/admin/cases/case-1", label: "← Back to case" },
    });
  });

  it("is refused without access to client data", async () => {
    getDomainAccess.mockResolvedValue("none");

    await open();

    expect(screen.queryByTestId("analysis")).not.toBeInTheDocument();
    expect(adminMock.from).not.toHaveBeenCalled();
  });
});
