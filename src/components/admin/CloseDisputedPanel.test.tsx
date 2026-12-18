import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import CloseDisputedPanel from "./CloseDisputedPanel";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

beforeEach(() => {
  vi.clearAllMocks();
});

function panel(canClose = true) {
  return (
    <CloseDisputedPanel
      caseId="case-1"
      negotiationStatus="PROVIDER_NO_ERROR"
      lastContactAt="2026-12-15T13:28:00Z"
      canClose={canClose}
    />
  );
}

const BUTTON = "Close — provider disputes the findings";

// The ending Segun asked for on 2026-12-15, for the case that goes back
// and forth until a person decides it is not going anywhere. The API
// landed in #78 with no way to reach it from the admin screen.
describe("closing a case the provider disputed", () => {
  it("asks for confirmation before it closes anything", async () => {
    const user = userEvent.setup();
    global.fetch = vi.fn();
    render(panel());

    await user.click(screen.getByRole("button", { name: BUTTON }));

    expect(screen.getByRole("button", { name: "Close the case" })).toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("posts to the disputed route, not the non-response one", async () => {
    const user = userEvent.setup();
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;
    render(panel());

    await user.click(screen.getByRole("button", { name: BUTTON }));
    await user.click(screen.getByRole("button", { name: "Close the case" }));

    const [url] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("/api/admin/cases/case-1/negotiation/close-disputed");
    expect(url).not.toContain("no-response");
  });

  it("sends the reason the admin typed, for the case file", async () => {
    const user = userEvent.setup();
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;
    render(panel());

    await user.click(screen.getByRole("button", { name: BUTTON }));
    await user.type(screen.getByLabelText(/Reason/), "Third refusal, no new argument");
    await user.click(screen.getByRole("button", { name: "Close the case" }));

    const [, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ reason: "Third refusal, no new argument" });
  });

  // The client is told a different story by this ending than by the
  // other one, and their files move. Saying so is the point of it.
  it("tells the admin the client is pointed at their completed cases", async () => {
    const user = userEvent.setup();
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;
    render(panel());

    await user.click(screen.getByRole("button", { name: BUTTON }));
    await user.click(screen.getByRole("button", { name: "Close the case" }));

    expect(await screen.findByText(/completed cases/)).toBeInTheDocument();
    expect(refresh).toHaveBeenCalled();
  });

  it("surfaces the route's refusal rather than claiming success", async () => {
    const user = userEvent.setup();
    global.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "This provider hasn't responded, so the case can't be closed as disputed." }), {
          status: 409,
        }),
    ) as typeof fetch;
    render(panel());

    await user.click(screen.getByRole("button", { name: BUTTON }));
    await user.click(screen.getByRole("button", { name: "Close the case" }));

    expect(await screen.findByText(/hasn't responded/)).toBeInTheDocument();
    expect(screen.queryByText("Case closed")).not.toBeInTheDocument();
  });

  it("is disabled without full access to the negotiation domain", () => {
    render(panel(false));
    expect(screen.getByRole("button", { name: BUTTON })).toBeDisabled();
  });
});
