// Puts the QA account's case into the state the engine would have left it
// in, so the case screens can be driven while the real engine is
// unreachable. Writes nothing outside the QA account.
//
// `--undo` puts it back.
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const env = Object.fromEntries(
  readFileSync(`${ROOT}/.env.local`, "utf8")
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
);
const S = env.NEXT_PUBLIC_SUPABASE_URL;
const K = env.SUPABASE_SERVICE_ROLE_KEY;
const account = JSON.parse(readFileSync(`${ROOT}/scripts/qa/.out/qa-account.json`, "utf8"));
const NEG = process.env.STUB_NEGOTIATION_ID ?? "11111111-2222-3333-4444-555555555555";
const undo = process.argv.includes("--undo");

async function rest(path, init = {}) {
  const r = await fetch(`${S}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: K,
      Authorization: `Bearer ${K}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(init.headers ?? {}),
    },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path} -> ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const cases = await rest(`cases?user_id=eq.${account.userId}&select=id,bill_id&order=created_at.desc&limit=1`);
if (!cases.length) {
  console.error("no case on the QA account");
  process.exit(1);
}
const { id, bill_id } = cases[0];

if (undo) {
  await rest(`cases?id=eq.${id}`, {
    method: "PATCH",
    body: JSON.stringify({
      status: "scanning",
      negotiation_id: null,
      appeal_letter_text: null,
      letter_sent_at: null,
      errors_detected: null,
      savings_found: null,
      adjusted_total: null,
    }),
  });
  console.log(`reverted case ${id}`);
  process.exit(0);
}

const APPEAL = [
  "North Valley Hospital",
  "Billing Department",
  "",
  "**Patient:** Jordan Taylor",
  "**Account #:** IMG12345",
  "**Date of Service:** 2026-07-18",
  "",
  "Dear Billing Department,",
  "",
  "We write on behalf of Jordan Taylor regarding the statement dated 1 August 2026",
  "for account IMG12345, which shows total charges of $12,450.00 and a patient",
  "responsibility of $4,450.00.",
  "",
  "Our review identified charges that appear to be duplicated or unsupported, and we",
  "dispute them formally. We request a corrected statement reflecting the adjustments",
  "set out in the enclosed analysis.",
  "",
  "Sincerely,",
  "BillFixr, on behalf of Jordan Taylor",
].join("\n");

const ANALYSIS = {
  summary: "Three charges on this statement appear duplicated or unsupported.",
  total_billed: 12450,
  patient_due: 4450,
  errors: [
    { code: "80053", description: "Comprehensive metabolic panel billed twice on the same date", amount: 420 },
    { code: "J1100", description: "Dexamethasone units exceed the documented dose", amount: 310 },
    { code: "99285", description: "Emergency visit level not supported by the record", amount: 1150 },
  ],
};

await rest(`cases?id=eq.${id}`, {
  method: "PATCH",
  body: JSON.stringify({
    status: "response_received",
    negotiation_id: NEG,
    appeal_letter_text: APPEAL,
    letter_sent_at: "2026-12-10T09:00:00Z",
    errors_detected: 3,
    savings_found: 1880,
    adjusted_total: 2570,
  }),
});
await rest(`bills?id=eq.${bill_id}`, {
  method: "PATCH",
  body: JSON.stringify({
    status: "analyzed",
    provider_name: "North Valley Hospital",
    analysis_result: ANALYSIS,
  }),
});
console.log(`case ${id} -> response_received, negotiation ${NEG}`);
console.log(`bill ${bill_id} -> analyzed`);
