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

  it.each([
    ["image/jpeg", "100%"],
    ["application/pdf", ""],
  ])("fits the page to the window only for a photo (%s)", (contentType, maxWidth) => {
    render(<DocumentViewer title="New Bill" url="/bill" onClose={vi.fn()} />);
    const frame = screen.getByTitle("New Bill");
    const doc = document.implementation.createHTMLDocument();
    const photo = doc.body.appendChild(doc.createElement("img"));
    Object.defineProperty(doc, "contentType", { value: contentType });
    Object.defineProperty(frame, "contentDocument", { value: doc });

    fireEvent.load(frame);
    expect(photo.style.maxWidth).toBe(maxWidth);
  });

  it("says a file could not be opened, and tries again when asked", () => {
    render(<DocumentViewer title="New Bill" url="/bill" onClose={vi.fn()} />);
    const frame = screen.getByTitle("New Bill");
    Object.defineProperty(frame, "contentDocument", { value: { contentType: "application/json" } });
    fireEvent.load(frame);

    expect(screen.getByRole("alert")).toHaveTextContent("It is safe with us");
    expect(screen.queryByTitle("New Bill")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.getByTitle("New Bill")).toHaveAttribute("src", "/bill");
  });

  it.each(["load", "error"] as const)("stops saying so for an image on %s", (event) => {
    render(<DocumentViewer title="Photo" filename="page.jpg" url="/page" onClose={vi.fn()} />);
    expect(screen.getByRole("status")).toBeInTheDocument();

    fireEvent[event](screen.getByAltText("Photo"));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
