import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";

const mock = createSupabaseMock();
const renderEngineLetter = vi.fn();

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => mock.client }));
vi.mock("@/lib/engineLetterPdf", () => ({
  renderEngineLetter: (...a: unknown[]) => renderEngineLetter(...a),
  engineLetterResponseHeaders: () => ({ "Content-Type": "application/pdf" }),
}));

const { GET } = await import("./route");

const params = Promise.resolve({ id: "case-1", messageId: "m1" });
const USER = { id: "user-1" };

function queueCase(status: string, userId = USER.id) {
  mock.queueResult("cases", {
    data: { id: "case-1", user_id: userId, status, negotiation_id: "n1" },
    error: null,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mock.reset();
  mock.getUser.mockResolvedValue({ data: { user: USER } });
  renderEngineLetter.mockResolvedValue({ bytes: new Uint8Array([1, 2, 3]), filename: "letter.pdf" });
});

describe("GET /api/dashboard/cases/[id]/engine-letter/[messageId]", () => {
  it("refuses an unauthenticated request", async () => {
    mock.getUser.mockResolvedValue({ data: { user: null } });
    expect((await GET(new Request("http://t/l"), { params })).status).toBe(401);
  });

  it("will not serve someone else's letter", async () => {
    queueCase("letter_sent", "someone-else");
    expect((await GET(new Request("http://t/l"), { params })).status).toBe(404);
  });

  // The mark used to come off at isCaseCompleted(), which counts
  // `resolved` -- a reduction agreed and the success fee outstanding.
  it("watermarks it while the fee is still outstanding", async () => {
    queueCase("resolved");
    await GET(new Request("http://t/l"), { params });
    expect(renderEngineLetter).toHaveBeenCalledWith("n1", "m1", "BillFixr");
  });

  it("watermarks it on a case still being worked", async () => {
    queueCase("awaiting_response");
    await GET(new Request("http://t/l"), { params });
    expect(renderEngineLetter).toHaveBeenCalledWith("n1", "m1", "BillFixr");
  });

  it("stops watermarking once the fee is paid", async () => {
    queueCase("paid");
    await GET(new Request("http://t/l"), { params });
    expect(renderEngineLetter).toHaveBeenCalledWith("n1", "m1", null);
  });

  it("stops watermarking on an ending that charges no fee", async () => {
    queueCase("closed_no_errors");
    await GET(new Request("http://t/l"), { params });
    expect(renderEngineLetter).toHaveBeenCalledWith("n1", "m1", null);
  });
});
