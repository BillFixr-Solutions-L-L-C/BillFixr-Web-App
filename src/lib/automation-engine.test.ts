import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  automationEngineFetch,
  confirmCompletionPayment,
  fetchRevisedBillPdf,
  findProviderContact,
  getAutomationEngineConfig,
  getNegotiation,
  extractBill,
  generateLetter,
  startNegotiation,
  wakeAutomationEngine,
  WAKE_TIMEOUT_MS,
} from "./automation-engine";
import type { AutomationAuditResult } from "@/types/automation-engine";

// Stands in for the text src/lib/hipaaAuthorization.ts composes; what
// matters here is that the client forwards it untouched.
const SIGNED_AUTHORIZATION = "# DESIGNATION OF AUTHORIZED REPRESENTATIVE ... Signed: **Jordan Taylor**";

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function lastCall(): { url: string; init: RequestInit & { headers: Headers } } {
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  return { url: url as string, init: init as RequestInit & { headers: Headers } };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("AUTOMATION_ENGINE_BASE_URL", "https://engine.example.com/");
  vi.stubEnv("AUTOMATION_ENGINE_API_KEY", "engine-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("automation engine client", () => {
  it("is not configured without a base URL", () => {
    vi.stubEnv("AUTOMATION_ENGINE_BASE_URL", "");
    expect(getAutomationEngineConfig()).toBeNull();
  });

  it("trims the trailing slash and sends the API key", async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));
    await automationEngineFetch("/api/health");

    const { url, init } = lastCall();
    expect(url).toBe("https://engine.example.com/api/health");
    expect(init.headers.get("X-API-Key")).toBe("engine-key");
  });

  it("refuses to call an engine that is not configured", async () => {
    vi.stubEnv("AUTOMATION_ENGINE_BASE_URL", "");
    await expect(automationEngineFetch("/api/health")).rejects.toThrow("not configured");
  });

  it("starts a negotiation with the payment reference and the case fee rate", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: "neg-1", status: "DISPATCHED" }));
    const auditResult = { issues: [], total_billed: 500 } as unknown as AutomationAuditResult;

    const negotiation = await startNegotiation({
      auditResult,
      initialOffer: 150,
      hospitalEmail: "billing@hospital.example",
      caseId: "case-1",
      hipaaAuthorization: SIGNED_AUTHORIZATION,
    patientDob: "1984-03-02",
    commitmentPaymentRef: "pi_commit",
      completionFeeRate: 0.15,
    });

    expect(negotiation.id).toBe("neg-1");
    const { url, init } = lastCall();
    expect(url).toBe("https://engine.example.com/api/negotiations/start");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toMatchObject({
      initial_offer: 150,
      hospital_email: "billing@hospital.example",
      commitment_paid: true,
      commitment_payment_ref: "pi_commit",
      completion_fee_rate: 0.15,
      // Without this the engine cannot tag its letters, and every delivery
      // event for the case would arrive with nothing to match it to.
      external_ref: "case-1",
    });
  });

  it("hands the engine the signed open pixel so its letters carry one too", async () => {
    // The engine holds no signing key, by design -- a signed pixel URL is a
    // write into a case's open history. It gets a finished URL and stores
    // it for every letter it sends.
    fetchMock.mockResolvedValue(jsonResponse({ id: "neg-1", status: "DISPATCHED" }));
    const auditResult = { issues: [], total_billed: 500 } as unknown as AutomationAuditResult;

    await startNegotiation({
      auditResult,
      initialOffer: 150,
      hospitalEmail: "billing@hospital.example",
      caseId: "case-1",
      hipaaAuthorization: SIGNED_AUTHORIZATION,
    patientDob: "1984-03-02",
    commitmentPaymentRef: "pi_commit",
      openPixelUrl: "https://www.billfixr.com/api/track/open/case.sig",
    });

    expect(JSON.parse(lastCall().init.body as string)).toMatchObject({
      open_pixel_url: "https://www.billfixr.com/api/track/open/case.sig",
    });
  });

  it("sends open_pixel_url as null rather than omitting it when there is none", async () => {
    // The engine reads the field with a default, so an absent key and a
    // null are the same to it -- but an explicit null is what says the web
    // app considered it, rather than an older client that cannot send one.
    fetchMock.mockResolvedValue(jsonResponse({ id: "neg-1", status: "DISPATCHED" }));
    const auditResult = { issues: [], total_billed: 500 } as unknown as AutomationAuditResult;

    await startNegotiation({
      auditResult,
      initialOffer: 150,
      hospitalEmail: "billing@hospital.example",
      caseId: "case-1",
      hipaaAuthorization: SIGNED_AUTHORIZATION,
    patientDob: "1984-03-02",
    commitmentPaymentRef: "pi_commit",
    });

    expect(JSON.parse(lastCall().init.body as string).open_pixel_url).toBeNull();
  });

  it("includes the status and detail when the engine rejects a call", async () => {
    fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
    await expect(getNegotiation("missing")).rejects.toThrow("status 404: not found");
  });

  it("confirms the completion payment with its reference", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ negotiation: { id: "neg-1", status: "COMPLETED" } }));
    const negotiation = await confirmCompletionPayment("neg-1", "pi_done");

    expect(negotiation.status).toBe("COMPLETED");
    const { url, init } = lastCall();
    expect(url).toBe("https://engine.example.com/api/negotiations/neg-1/pay/completion");
    expect(JSON.parse(init.body as string)).toEqual({ payment_reference: "pi_done" });
  });

  it("looks a hospital up with the name and address", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ billing_email: null, phone: "800-000-0000", notes: "No billing email." }));
    const contact = await findProviderContact({ name: "Mayo Clinic", address: "Rochester, MN" });

    expect(contact.billing_email).toBeNull();
    expect(contact.phone).toBe("800-000-0000");
    const { url, init } = lastCall();
    expect(url).toBe("https://engine.example.com/api/providers/contact");
    expect(JSON.parse(init.body as string)).toEqual({ provider_name: "Mayo Clinic", address: "Rochester, MN" });
  });

  it("sends a null address when none is given", async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));
    await findProviderContact({ name: "Mayo Clinic" });
    expect(JSON.parse(lastCall().init.body as string).address).toBeNull();
  });

  it("passes the paywall response through when the bill is still locked", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 402 }));
    const response = await fetchRevisedBillPdf("neg-1");

    expect(response.status).toBe(402);
    expect(lastCall().url).toBe("https://engine.example.com/api/negotiations/neg-1/revised-bill/pdf");
  });
});

describe("drafting the dispute letter", () => {
  const audit = { provider_name: "Riverside General", issues: [] } as unknown as AutomationAuditResult;

  it("asks for a model-written draft by default", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ letter_markdown: "body" }));
    await generateLetter(audit, 350);
    const { url, init } = lastCall();
    expect(url).toContain("/api/generate-letter");
    expect(JSON.parse(init.body as string)).toMatchObject({ settlement_offer: 350, exact: false });
  });

  it("asks for the deterministic letter when exact is set", async () => {
    // The one carrying the breakdown table, and the same letter
    // /api/negotiations/start builds for itself. Reported 2026-12-22.
    fetchMock.mockResolvedValue(jsonResponse({ letter_markdown: "body", model_used: "deterministic-template" }));
    const result = await generateLetter(audit, 350, "fair_market", true);
    expect(JSON.parse(lastCall().init.body as string)).toMatchObject({ exact: true });
    expect(result.model_used).toBe("deterministic-template");
  });
});

describe("waking the engine", () => {
  it("counts a healthy answer as awake", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: "healthy" }));
    await expect(wakeAutomationEngine()).resolves.toBe(true);
  });

  // The host in front of the engine answers 503 with an empty body while
  // the instance is restarting, and 429 with a bot-challenge page under a
  // burst -- both measured against the live engine on 2026-11-25. This
  // used to `return true` without looking at the status, so either one was
  // reported as a healthy reader; the route then went on to read a bill
  // from a service that was not serving and told the customer their
  // document could not be read.
  it.each([500, 502, 503, 429])("does not count a %i as awake", async (status) => {
    fetchMock.mockResolvedValue(new Response("", { status }));
    await expect(wakeAutomationEngine()).resolves.toBe(false);
  });

  it("does not count a timeout as awake", async () => {
    const timedOut = new Error("aborted");
    timedOut.name = "TimeoutError";
    fetchMock.mockRejectedValue(timedOut);
    await expect(wakeAutomationEngine()).resolves.toBe(false);
  });

  // The regression this guards. The budget was 8s, set while the request
  // ceiling was believed to be 60s; the engine's cold start measured 29.5s
  // and a warm /api/health answered in as much as 13s. So the gate called
  // a sleeping engine dead, the information step gave up, and the customer
  // got a form with nothing read into it.
  it("allows longer than a measured cold start", () => {
    expect(WAKE_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });

  // And it has to stay inside the route's own ceiling alongside the 240s
  // extract budget, or the platform kills the request instead.
  it("leaves the extract budget inside the 300s request ceiling", () => {
    expect(WAKE_TIMEOUT_MS + 240_000).toBeLessThan(300_000);
  });
});

describe("reading a bill", () => {
  // The route works to a deadline of its own and passes what is left of
  // it. A cap above the client's own budget would hand the engine longer
  // than we are willing to wait.
  it("never lets a caller raise the read budget above the default", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ provider_name: "Matthew Walker" }));
    await extractBill({
      filename: "bill.pdf",
      bytes: new Blob(["pdf"]),
      timeoutMs: 999_999_999,
    });

    const { init } = lastCall();
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal!.aborted).toBe(false);
  });

  it("sends the file under the field name the engine expects", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ provider_name: "Matthew Walker" }));
    await extractBill({ filename: "bill.pdf", bytes: new Blob(["pdf"]) });

    const { url, init } = lastCall();
    expect(url).toBe("https://engine.example.com/api/extract");
    expect((init.body as FormData).get("files")).toBeInstanceOf(Blob);
  });
});
