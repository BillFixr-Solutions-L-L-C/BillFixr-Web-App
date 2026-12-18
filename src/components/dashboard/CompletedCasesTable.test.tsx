import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import CompletedCasesTable from "./CompletedCasesTable";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

beforeEach(() => {
  vi.clearAllMocks();
});

const ROW = {
  id: "case-1",
  filename: "crown-med.pdf",
  provider: "Crown Med Hospital Center",
  uploadedAt: "2026-07-14T00:00:00Z",
  appealLetterSent: true,
  savings: 2345,
};

describe("CompletedCasesTable", () => {
  it("shows an empty state when there are no completed cases", () => {
    render(<CompletedCasesTable rows={[]} />);
    expect(screen.getByText(/No completed cases yet/)).toBeInTheDocument();
  });

  it("renders the columns from the design and links to the case", () => {
    render(<CompletedCasesTable rows={[ROW]} />);
    for (const header of ["Bill", "Provider", "Upload Date", "Appeal Letter", "Status", "Proposed Savings"]) {
      expect(screen.getByText(header)).toBeInTheDocument();
    }
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(screen.getByText("Sent")).toBeInTheDocument();
    expect(screen.getByText("$2,345")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /crown-med.pdf/ })).toHaveAttribute(
      "href",
      "/dashboard/completed/case-1",
    );
  });

  it("falls back to a dash when savings or the letter are missing", () => {
    render(<CompletedCasesTable rows={[{ ...ROW, savings: null, appealLetterSent: false, uploadedAt: null }]} />);
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(3);
  });
});

describe("opening a completed case", () => {
  // Reported 2026-12-18: "clicking is only working if I move the cursor on
  // the bill.pdf". Exactly true -- the link wrapped the contents of the
  // first cell and the other five cells were plain text.
  it("opens the case from a cell that is not the filename", () => {
    render(<CompletedCasesTable rows={[ROW]} />);

    fireEvent.click(screen.getByText("Crown Med Hospital Center"));

    expect(push).toHaveBeenCalledWith(`/dashboard/completed/${ROW.id}`);
  });

  it("opens it from the savings cell at the far end of the row", () => {
    render(<CompletedCasesTable rows={[ROW]} />);

    fireEvent.click(screen.getByText(/\$/));

    expect(push).toHaveBeenCalledWith(`/dashboard/completed/${ROW.id}`);
  });

  it("keeps the real link, so a keyboard and a middle-click still work", () => {
    // The handler is the mouse affordance; the link is the control. A row
    // that only responded to onClick could not be tabbed to or opened in
    // a new tab.
    render(<CompletedCasesTable rows={[ROW]} />);

    expect(screen.getByRole("link", { name: /crown-med\.pdf/ })).toHaveAttribute(
      "href",
      `/dashboard/completed/${ROW.id}`,
    );
  });

  it("does not navigate while text is being selected", () => {
    // Without this, dragging across a provider name to copy it navigates
    // away the moment the mouse comes up.
    const selection = vi.spyOn(window, "getSelection").mockReturnValue({
      toString: () => "Crown Med",
    } as unknown as Selection);
    render(<CompletedCasesTable rows={[ROW]} />);

    fireEvent.click(screen.getByText("Crown Med Hospital Center"));

    expect(push).not.toHaveBeenCalled();
    selection.mockRestore();
  });
});
