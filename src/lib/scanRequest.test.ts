import { describe, expect, it, vi } from "vitest";
import { requestScan, SCAN_MESSAGES, SCAN_TIMEOUT_MS } from "./scanRequest";

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function brokenBodyResponse(status: number): Response {
  // What a gateway actually sends: HTML, or nothing. Parsing it throws.
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new SyntaxError("Unexpected token < in JSON");
    },
  } as unknown as Response;
}

describe("requestScan", () => {
  it("returns the body when the analysis succeeds", async () => {
    const fetcher = vi.fn(async () => jsonResponse(200, { errorsDetected: 3, savingsFound: 1880 }));
    const outcome = await requestScan("case-1", { fetcher: fetcher as unknown as typeof fetch });
    expect(outcome).toEqual({ ok: true, body: { errorsDetected: 3, savingsFound: 1880 } });
  });

  it("sends the case id and the skipLetter flag", async () => {
    const fetcher = vi.fn(async () => jsonResponse(200, {}));
    await requestScan("case-1", { skipLetter: true, fetcher: fetcher as unknown as typeof fetch });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/dev/process-with-ai");
    expect(JSON.parse(init.body as string)).toEqual({ caseId: "case-1", skipLetter: true });
  });

  it("gives up only after the server certainly has", async () => {
    // A shorter ceiling would abort work that is still legitimately
    // running: the route reads a bill with a vision model, behind a free
    // instance that may be cold, and its own maxDuration is 300s.
    expect(SCAN_TIMEOUT_MS).toBeGreaterThan(300_000);
  });

  it("reports a rejected fetch instead of throwing", async () => {
    // THE bug this file exists for. A rejected fetch used to throw out of
    // the scan into an effect that never caught it, so no error was ever
    // set and the spinner ran for ever.
    const fetcher = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const outcome = await requestScan("case-1", { fetcher: fetcher as unknown as typeof fetch });
    expect(outcome).toEqual({ ok: false, message: SCAN_MESSAGES.offline });
  });

  it("tells a timeout apart from a dead connection", async () => {
    // Different advice to the reader: one says wait and retry, the other
    // says check your connection.
    const timedOut = vi.fn(async () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    });
    const outcome = await requestScan("case-1", { fetcher: timedOut as unknown as typeof fetch });
    expect(outcome).toEqual({ ok: false, message: SCAN_MESSAGES.timeout });
  });

  it("actually aborts rather than waiting for ever", async () => {
    // A request that never comes back is the other half of the same bug.
    const hangs = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "TimeoutError";
            reject(err);
          });
        }),
    );
    const outcome = await requestScan("case-1", {
      fetcher: hangs as unknown as typeof fetch,
      timeoutMs: 20,
    });
    expect(outcome).toEqual({ ok: false, message: SCAN_MESSAGES.timeout });
  });

  it("passes on what the server said went wrong", async () => {
    const fetcher = vi.fn(async () => jsonResponse(409, { error: "This bill hasn't been read yet." }));
    const outcome = await requestScan("case-1", { fetcher: fetcher as unknown as typeof fetch });
    expect(outcome).toEqual({ ok: false, message: "This bill hasn't been read yet." });
  });

  it("falls back when the server failed without saying why", async () => {
    // A 502 from a gateway carries HTML or nothing, so parsing the body
    // must not become a second way to throw.
    for (const res of [brokenBodyResponse(502), jsonResponse(503, {}), jsonResponse(500, { error: "   " })]) {
      const outcome = await requestScan("case-1", {
        fetcher: (async () => res) as unknown as typeof fetch,
      });
      expect(outcome).toEqual({ ok: false, message: SCAN_MESSAGES.failed });
    }
  });

  it("treats a success with an unparseable body as an empty one", async () => {
    const outcome = await requestScan("case-1", {
      fetcher: (async () => brokenBodyResponse(200)) as unknown as typeof fetch,
    });
    expect(outcome).toEqual({ ok: true, body: {} });
  });

  it("never throws, whatever happens", async () => {
    for (const fetcher of [
      async () => {
        throw new TypeError("Failed to fetch");
      },
      async () => {
        throw "a string, not an Error";
      },
      async () => brokenBodyResponse(504),
    ]) {
      await expect(
        requestScan("case-1", { fetcher: fetcher as unknown as typeof fetch }),
      ).resolves.toBeDefined();
    }
  });
});
