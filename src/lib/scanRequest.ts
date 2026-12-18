// Asking the app to read a bill, and turning every way that can fail into
// something the screen can say.
//
// This lived inline in the dashboard and handled exactly one failure:
// a response with `ok === false`. Everything else fell through:
//
//   - A REJECTED fetch -- socket dropped, browser offline, the gateway
//     closing the connection -- threw out of the scan into an effect that
//     never caught it. `scanError` was never set, so the ring went on
//     spinning with no message and no Try Again.
//   - A request that never came back at all had no ceiling on it, so it
//     did the same thing for ever.
//
// Both of those ARE what "the pipeline is down" looks like from a
// browser, which is the moment the screen most needs to speak. Found on
// 2026-12-18 with both Render services stuck refusing to wake.

/** Just over the route's own maxDuration of 300s, so the client only
 *  gives up once the server certainly has. Anything shorter would abort
 *  work that is still legitimately running -- the route reads a bill with
 *  a vision model, behind a free instance that may be cold. */
export const SCAN_TIMEOUT_MS = 310_000;

export type ScanBody = {
  errorsDetected?: unknown;
  savingsFound?: unknown;
  lineItems?: unknown;
  letterPending?: unknown;
  error?: unknown;
};

export type ScanOutcome = { ok: true; body: ScanBody } | { ok: false; message: string };

export const SCAN_MESSAGES = {
  timeout: "Reading your bill is taking longer than expected. Your upload is saved — please try again.",
  offline: "We couldn't reach our bill reader. Please check your connection and try again.",
  failed: "We couldn't analyze your bill. Please try again.",
  // The backstop, for a throw the request itself did not produce.
  unexpected: "Something went wrong while reading your bill. Please try again.",
} as const;

type Fetcher = typeof fetch;

/**
 * Runs the analysis request and reports what happened.
 *
 * Never throws. That is the point of it: the caller sets an error message
 * or moves on, and there is no third path where the screen is left
 * waiting on something that already finished.
 */
export async function requestScan(
  caseId: string,
  options: { skipLetter?: boolean; fetcher?: Fetcher; timeoutMs?: number } = {},
): Promise<ScanOutcome> {
  const doFetch = options.fetcher ?? fetch;
  let res: Response;
  try {
    res = await doFetch("/api/dev/process-with-ai", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ caseId, skipLetter: options.skipLetter ?? false }),
      signal: AbortSignal.timeout(options.timeoutMs ?? SCAN_TIMEOUT_MS),
    });
  } catch (err) {
    // A timeout and a dead connection are different things to a reader:
    // one says "wait and retry", the other says "check your connection".
    // Telling them apart costs one property.
    const name = (err as { name?: unknown })?.name;
    return {
      ok: false,
      message: name === "TimeoutError" ? SCAN_MESSAGES.timeout : SCAN_MESSAGES.offline,
    };
  }

  // A body that is not JSON is the normal shape of a gateway error --
  // Vercel and Render both answer 502/503 with HTML or nothing at all --
  // so parsing it must not become a second way to throw.
  const body = (await res.json().catch(() => null)) as ScanBody | null;
  if (!res.ok) {
    const stated = typeof body?.error === "string" ? body.error.trim() : "";
    return { ok: false, message: stated || SCAN_MESSAGES.failed };
  }
  return { ok: true, body: body ?? {} };
}
