import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import ProviderRepliesPanel from "./ProviderRepliesPanel";
import type { ProviderReply } from "@/lib/negotiationDocuments";

const REPLY: ProviderReply = {
  id: "m1",
  from: "billing@example-hospital.org",
  subject: "RE: Formal Notice of Disputed Account",
  body: "We have received your dispute and will review the account.",
  receivedAt: "2026-12-20T10:00:00Z",
  category: "ACKNOWLEDGEMENT",
  recommendedAction: null,
};

describe("ProviderRepliesPanel", () => {
  // The "Provider Responses" row in the document list above links to
  // #provider-replies. The id was missing, so the row pointed at an anchor
  // nothing on the page answered to -- and the document list handed that
  // anchor to the viewer, which framed the case screen inside itself.
  // Reported 2026-12-21.
  it("carries the anchor the document list links to", () => {
    const { container } = render(<ProviderRepliesPanel replies={[REPLY]} />);

    expect(container.querySelector("#provider-replies")).not.toBeNull();
  });

  it("shows the provider's own words", () => {
    render(<ProviderRepliesPanel replies={[REPLY]} />);

    expect(screen.getByText(/will review the account/)).toBeInTheDocument();
  });

  it("renders nothing at all when there are no replies", () => {
    // The anchor must not exist either: the row that targets it is only
    // built when replies.length > 0, and a stray empty panel would be a
    // heading claiming replies that are not there.
    const { container } = render(<ProviderRepliesPanel replies={[]} />);

    expect(container.firstChild).toBeNull();
  });
});
