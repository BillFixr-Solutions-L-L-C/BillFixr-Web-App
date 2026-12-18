// A stand-in for the automation engine, for driving the case screens when
// the real one cannot be reached.
//
// Written 2026-12-18, when both Render free services went into
// `x-render-routing: hibernate-wake-error` and would not wake, so an
// end-to-end run could not get past "Reading the details of your bill".
//
// It serves ONE negotiation and nothing else. It does not classify, does
// not draft, and above all does not send: every letter it reports is one
// it claims to have already sent, so nothing here can reach a provider.
// What it exists to exercise is the app's side of the contract -- the
// document list, the engine-letter routes and the admin reply panel --
// against the message shapes the real engine actually writes, copied from
// services/automation-engine (negotiator.py and server.py).
import { createServer } from "node:http";

const PORT = Number(process.env.STUB_PORT ?? 8787);
const ID = process.env.STUB_NEGOTIATION_ID ?? "11111111-2222-3333-4444-555555555555";
const SINK = "delivered@resend.dev";
const t = (mins) => new Date(Date.UTC(2026, 11, 10, 9, 0) + mins * 60_000).toISOString();

const messages = [
  {
    id: "msg-rebuttal-0001",
    direction: "OUTBOUND",
    sender: "BillFixr Advocate (Auto-Pilot)",
    recipient: SINK,
    subject: "RE: Formal Billing Dispute — Account #IMG12345",
    content_markdown: [
      "North Valley Hospital",
      "Billing Department",
      "",
      "**Patient:** Jordan Taylor",
      "**Account #:** IMG12345",
      "**Date of Service:** 2026-07-18",
      "",
      "Dear Billing Department,",
      "",
      "We write further to our dispute of 10 December 2026 concerning the above account.",
      "",
      "Your response states that the account is substantially correct. Before that position",
      "can be evaluated, we require the documentation that supports it. Under 45 CFR 164.524",
      "the patient is entitled to the records underlying the charges on this statement.",
      "",
      "We therefore request, within 30 days:",
      "",
      "1. A fully itemized bill listing every charge by CPT/HCPCS code, revenue code,",
      "   date of service, quantity and unit price.",
      "2. The medical records supporting each disputed line item.",
      "3. Your chargemaster rate for each disputed code.",
      "4. The remittance advice showing how the insurer adjudicated each line.",
      "",
      "We remain willing to resolve this without further escalation.",
      "",
      "Sincerely,",
      "BillFixr, on behalf of Jordan Taylor",
    ].join("\n"),
    status: "SENT",
    created_at: t(220),
    analysis: { event: "DISPUTE_REBUTTAL", generated_at: t(220) },
    proposed_action: { recommended_action: "Waiting for the itemized bill and documentation." },
  },
  {
    id: "msg-reply-0001",
    direction: "INBOUND",
    sender: SINK,
    recipient: "Jordan Taylor",
    subject: "RE: Formal Billing Dispute — Account #IMG12345",
    content_markdown: [
      "Thank you for your correspondence regarding account IMG12345.",
      "",
      "We have reviewed the charges you identified. We do not agree that the amount in",
      "question is as large as you state. Our billing department's position is that the",
      "account is substantially correct as issued.",
      "",
      "If you wish to pursue this further, please submit your itemized objection in writing.",
      "",
      "Patient Financial Services",
      "North Valley Hospital",
    ].join("\n"),
    status: "RECEIVED",
    created_at: t(180),
    analysis: { category: "DISPUTE_REJECTED", confidence: "high" },
    proposed_action: {
      recommended_action: "Request the itemized bill and the documentation for each disputed item.",
    },
  },
  {
    id: "msg-followup-0001",
    direction: "OUTBOUND",
    sender: "BillFixr Auto-Cadence Agent",
    recipient: SINK,
    subject: "Second notice — Account #IMG12345",
    content_markdown: [
      "**Patient:** Jordan Taylor",
      "**Account #:** IMG12345",
      "",
      "Dear Billing Department,",
      "",
      "We have not had a response to our dispute of 10 December 2026. This is our second",
      "notice. Please confirm receipt and provide the itemized statement requested.",
      "",
      "Sincerely,",
      "BillFixr, on behalf of Jordan Taylor",
    ].join("\n"),
    status: "SENT",
    created_at: t(120),
    analysis: { event: "FOLLOW_UP_2_SENT", step: 2, of: 3, hours_elapsed: 144 },
    proposed_action: { recommendation: "Awaiting hospital reply on thread (Cadence Step 2/3)." },
  },
  {
    id: "msg-notice-0001",
    direction: "SYSTEM",
    sender: "BillFixr",
    recipient: "Client",
    subject: "We have asked for the itemized bill",
    content_markdown:
      "Your provider replied without agreeing to the correction. We have asked them for the itemized bill and the documentation for each disputed item.",
    status: "SENT",
    created_at: t(221),
  },
];

const negotiation = {
  id: ID,
  tracking_code: "BFX-QA-0001",
  provider_name: "North Valley Hospital",
  patient_name: "Jordan Taylor",
  account_number: "IMG12345",
  total_billed: 12450,
  original_balance_due: 4450,
  current_demanded_balance: 4450,
  current_offer: 1800,
  status: "DISPUTE_ESCALATION",
  hospital_email: SINK,
  support_email: SINK,
  auto_pilot_enabled: 1,
  cadence_step: 2,
  commitment_paid: true,
  settled_amount: null,
  completion_fee: null,
  completion_paid: false,
  pending_settlement_amount: null,
  held_for_review_at: null,
  held_for_review_reason: null,
  promise_chase_step: 0,
  promise_chase_last_at: null,
  promise_chase_exhausted_at: null,
  promise_chase_exhausted_reason: null,
  revised_bill_available: false,
  revised_bill_has_pdf: false,
  messages,
  created_at: t(0),
  updated_at: t(221),
};

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const send = (code, body) => {
    const text = JSON.stringify(body);
    res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
    res.end(text);
  };
  console.log(`${req.method} ${url.pathname}`);
  if (url.pathname === "/api/health") {
    return send(200, { status: "healthy", stub: true, ready: true, openrouter_configured: false });
  }
  if (url.pathname.startsWith("/api/negotiations/")) {
    return send(200, negotiation);
  }
  return send(404, { error: "the stub only serves health and one negotiation" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`stub engine on http://127.0.0.1:${PORT}  negotiation ${ID}`);
});
