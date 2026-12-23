import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import CloseCasePanel from "./CloseCasePanel";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ ok: true, autopilotStopped: true }), { status: 200 })),
  );
});

const OPEN = "Close for another reason";

async function openPanel(canClose = true) {
  const user = userEvent.setup();
  render(<CloseCasePanel caseId="case-1" canClose={canClose} />);
  await user.click(screen.getByRole("button", { name: OPEN }));
  return user;
}

// Reported 2026-12-21: "Reason of closing this case to move it to
// complete can't be only one, there are other reasons why the admin may
// need to close a case."
describe("closing a case for a reason of the admin's choosing", () => {
  it("asks before it closes anything", async () => {
    const user = userEvent.setup();
    render(<CloseCasePanel caseId="case-1" canClose />);
    expect(screen.queryByLabelText("Reason")).toBeNull();
    await user.click(screen.getByRole("button", { name: OPEN }));
    expect(screen.getByLabelText("Reason")).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("offers more than one reason, and not the provider verdicts", async () => {
    await openPanel();
    const options = screen.getAllByRole("option").map((o) => o.textContent);
    // The whole report: there was only ever one ending available.
    expect(options.length).toBeGreaterThan(3);
    expect(options).toContain("Duplicate of another case");
    expect(options.join(" ")).not.toMatch(/disputes the findings|didn't respond|never answered/i);
  });

  it("will not close without a reason chosen", async () => {
    await openPanel();
    expect(screen.getByRole("button", { name: "Close the case" }).hasAttribute("disabled")).toBe(true);
  });

  it("sends the reason and the note", async () => {
    const user = await openPanel();
    await user.selectOptions(screen.getByLabelText("Reason"), "duplicate_case");
    await user.type(screen.getByLabelText("Note (optional)"), "same as 4821");
    await user.click(screen.getByRole("button", { name: "Close the case" }));

    expect(fetch).toHaveBeenCalledWith(
      "/api/admin/cases/case-1/close",
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse((fetch as unknown as { mock: { calls: [string, { body: string }][] } }).mock.calls[0][1].body);
    expect(body).toEqual({ reason: "duplicate_case", note: "same as 4821" });
  });

  it("holds the close until a reason that needs a note has one", async () => {
    const user = await openPanel();
    await user.selectOptions(screen.getByLabelText("Reason"), "other");
    // The label itself changes, so there is no guessing which ones need it.
    expect(screen.getByLabelText("Note (required)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close the case" }).hasAttribute("disabled")).toBe(true);

    await user.type(screen.getByLabelText("Note (required)"), "wrong patient");
    expect(screen.getByRole("button", { name: "Close the case" }).hasAttribute("disabled")).toBe(false);
  });

  it("says the note stays with the team", async () => {
    await openPanel();
    expect(screen.getByText(/never\s+this note/i)).toBeTruthy();
  });

  it("warns when the engine could not be told", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: true, autopilotStopped: false }), { status: 200 })),
    );
    const user = await openPanel();
    await user.selectOptions(screen.getByLabelText("Reason"), "client_withdrew");
    await user.click(screen.getByRole("button", { name: "Close the case" }));
    // The case is closed either way; autopilot may still be answering.
    expect(await screen.findByText(/autopilot may still be answering/i)).toBeTruthy();
  });

  it("says nothing about autopilot when it was stopped", async () => {
    const user = await openPanel();
    await user.selectOptions(screen.getByLabelText("Reason"), "client_withdrew");
    await user.click(screen.getByRole("button", { name: "Close the case" }));
    expect(await screen.findByText(/no success fee has been charged/i)).toBeTruthy();
    expect(screen.queryByText(/autopilot may still be answering/i)).toBeNull();
  });

  it("shows the server's error instead of claiming success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "This case is already finished." }), { status: 409 })),
    );
    const user = await openPanel();
    await user.selectOptions(screen.getByLabelText("Reason"), "client_withdrew");
    await user.click(screen.getByRole("button", { name: "Close the case" }));
    expect(await screen.findByText("This case is already finished.")).toBeTruthy();
    expect(screen.queryByText(/no success fee has been charged/i)).toBeNull();
  });

  it("cannot be used without full access to the negotiation domain", async () => {
    render(<CloseCasePanel caseId="case-1" canClose={false} />);
    expect(screen.getByRole("button", { name: OPEN }).hasAttribute("disabled")).toBe(true);
  });
});
