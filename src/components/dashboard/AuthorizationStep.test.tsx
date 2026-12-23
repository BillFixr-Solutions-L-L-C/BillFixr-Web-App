import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The step carries LegalTranslationNotice, which reaches for the router
// to offer "read this in English". It renders nothing in English, but
// its hooks still run.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const AuthorizationStep = (await import("./AuthorizationStep")).default;

const originalFetch = global.fetch;
const PREVIEW = "# DESIGNATION OF AUTHORIZED REPRESENTATIVE ... North Valley Hospital ... IMG12345";

function respond(get: unknown, getStatus = 200, post: unknown = { signed: true }, postStatus = 200) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const isPost = init?.method === "POST";
    return {
      ok: (isPost ? postStatus : getStatus) < 400,
      status: isPost ? postStatus : getStatus,
      json: async () => (isPost ? post : get),
    } as Response;
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

function unsigned() {
  return respond({ signed: false, patientName: "Jordan Taylor", preview: PREVIEW });
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("AuthorizationStep", () => {
  it("shows the document the server composed", async () => {
    unsigned();
    render(<AuthorizationStep billId="bill-1" onSigned={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("authorization-document")).toHaveTextContent("IMG12345"));
  });

  it("will not let them sign until all three are given", async () => {
    // A name, a date of birth and the agreement. An authorisation signed
    // by a ticked box alone is not one, and the name arrives prefilled
    // from the profile, so the box alone is exactly what would happen.
    unsigned();
    const user = userEvent.setup();
    render(<AuthorizationStep billId="bill-1" onSigned={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText(/full legal name/i)).toHaveValue("Jordan Taylor"));

    const button = screen.getByRole("button", { name: /i authorize/i });
    expect(button).toBeDisabled();

    await user.click(screen.getByRole("checkbox"));
    expect(button).toBeDisabled();

    await user.type(screen.getByLabelText(/date of birth/i), "1984-03-02");
    expect(button).toBeEnabled();
  });

  it("sends who is signing, never what they are signing", async () => {
    const fetchMock = unsigned();
    const user = userEvent.setup();
    render(<AuthorizationStep billId="bill-1" onSigned={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText(/full legal name/i)).toHaveValue("Jordan Taylor"));

    await user.click(screen.getByRole("checkbox"));
    await user.type(screen.getByLabelText(/date of birth/i), "1984-03-02");
    await user.click(screen.getByRole("button", { name: /i authorize/i }));

    const post = fetchMock.mock.calls.find((call) => call[1]?.method === "POST")!;
    const body = JSON.parse(String(post[1]!.body));
    expect(body).toEqual({ patientName: "Jordan Taylor", dateOfBirth: "1984-03-02", agreed: true });
    // The text is the server's to compose; a browser that could send it
    // could choose it.
    expect(JSON.stringify(body)).not.toContain("DESIGNATION");
  });

  it("moves on once it is signed", async () => {
    unsigned();
    const onSigned = vi.fn();
    const user = userEvent.setup();
    render(<AuthorizationStep billId="bill-1" onSigned={onSigned} />);
    await waitFor(() => expect(screen.getByLabelText(/full legal name/i)).toHaveValue("Jordan Taylor"));

    await user.click(screen.getByRole("checkbox"));
    await user.type(screen.getByLabelText(/date of birth/i), "1984-03-02");
    await user.click(screen.getByRole("button", { name: /i authorize/i }));

    await waitFor(() => expect(onSigned).toHaveBeenCalled());
  });

  it("does not ask for a signature it already has", async () => {
    respond({ signed: true, signedAt: "2026-12-23T09:30:00.000Z", text: PREVIEW });
    const onSigned = vi.fn();
    render(<AuthorizationStep billId="bill-1" onSigned={onSigned} />);
    await waitFor(() => expect(onSigned).toHaveBeenCalled());
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("sends them back for the case information rather than signing a blank", async () => {
    respond({ signed: false, missing: ["providerName"] }, 409);
    render(<AuthorizationStep billId="bill-1" onSigned={() => {}} />);
    await waitFor(() => expect(screen.getByText(/hospital and account details/i)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /i authorize/i })).not.toBeInTheDocument();
  });

  it("shows the server's reason when signing is refused", async () => {
    const user = userEvent.setup();
    respond(
      { signed: false, patientName: "Jordan Taylor", preview: PREVIEW },
      200,
      { error: "Enter your date of birth." },
      400,
    );
    const onSigned = vi.fn();
    render(<AuthorizationStep billId="bill-1" onSigned={onSigned} />);
    await waitFor(() => expect(screen.getByLabelText(/full legal name/i)).toHaveValue("Jordan Taylor"));

    await user.click(screen.getByRole("checkbox"));
    await user.type(screen.getByLabelText(/date of birth/i), "1984-03-02");
    await user.click(screen.getByRole("button", { name: /i authorize/i }));

    await waitFor(() => expect(screen.getByText("Enter your date of birth.")).toBeInTheDocument());
    expect(onSigned).not.toHaveBeenCalled();
  });
});
