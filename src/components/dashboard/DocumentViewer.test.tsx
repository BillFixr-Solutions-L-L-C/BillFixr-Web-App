import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import DocumentViewer from "./DocumentViewer";

describe("while a document is on its way", () => {
  it("says a file is loading until it has loaded", () => {
    render(<DocumentViewer title="New Bill" url="/bill" onClose={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading your document…");

    fireEvent.load(screen.getByTitle("New Bill"));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it.each(["load", "error"] as const)("stops saying so for an image on %s", (event) => {
    render(<DocumentViewer title="Photo" filename="page.jpg" url="/page" onClose={vi.fn()} />);
    expect(screen.getByRole("status")).toBeInTheDocument();

    fireEvent[event](screen.getByAltText("Photo"));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
