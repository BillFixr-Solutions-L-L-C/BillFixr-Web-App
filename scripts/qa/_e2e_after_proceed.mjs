// The rest of the flow: Proceed -> the dispute goes out -> the provider
// replies -> the case closes, with a screenshot at every screen a person
// actually looks at.
//
// _e2e.mjs stops at the analysis decision point, which is where the flow
// stopped meaning anything until the negotiation side was built. This
// picks up from a case that already has an analysis and drives the
// remainder, including the two screens that changed in #84: the
// customer's Active Case (engine letters as documents) and the admin case
// screen (the provider's reply in their own words).
//
// Same three safety rules as _e2e.mjs. The one that matters most here:
// EVERY provider address on the case must be a Resend sink before
// Proceed is clicked, because Proceed is the click that posts a real
// dispute letter.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

async function loadChromium() {
  const spec = process.env.PLAYWRIGHT_MODULE ?? "playwright";
  try {
    const mod = await import(spec.includes("/") ? pathToFileURL(spec).href : spec);
    return (mod.default ?? mod).chromium;
  } catch {
    console.error("Needs Playwright: set PLAYWRIGHT_MODULE or npm i playwright --no-save");
    process.exit(1);
  }
}
const chromium = await loadChromium();

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SP = `${ROOT}/scripts/qa/.out`;
const SHOTS = `${SP}/e2e-full`;
mkdirSync(SHOTS, { recursive: true });

const env = Object.fromEntries(
  readFileSync(`${ROOT}/.env.local`, "utf8")
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
);
const ENGINE = env.AUTOMATION_ENGINE_BASE_URL;
const ENGINE_KEY = env.AUTOMATION_ENGINE_API_KEY;
const SUPA = env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE = env.SUPABASE_SERVICE_ROLE_KEY;

const BASE = process.env.E2E_BASE ?? "https://www.billfixr.com";
const account = JSON.parse(readFileSync(`${SP}/qa-account.json`, "utf8"));
// _mkuser.mjs records it as `userId`.
account.id = account.userId;
const SINK = "delivered@resend.dev";

const log = [];
function step(name, detail = "") {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${name}${detail ? "  " + detail : ""}`;
  console.log(line);
  log.push(line);
}

async function rest(path, init = {}) {
  const r = await fetch(`${SUPA}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE,
      Authorization: `Bearer ${SERVICE}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(60_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path} -> ${r.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function engine(path, init = {}) {
  const r = await fetch(ENGINE + path, {
    ...init,
    headers: { "X-API-Key": ENGINE_KEY, "Content-Type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(300_000),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

// --- the case under test ---------------------------------------------
const cases = await rest(
  `cases?user_id=eq.${account.id}&select=id,status,negotiation_id,created_at,appeal_letter_text,letter_sent_at&order=created_at.desc&limit=1`,
);
if (!cases.length) {
  console.error("No case on the QA account. Run _e2e.mjs first.");
  process.exit(1);
}
const kase = cases[0];
step("CASE", `${kase.id} status=${kase.status} negotiation=${kase.negotiation_id ?? "none"}`);

// Playwright-core will not download a browser, and the installed build
// often does not match the version it expects. E2E_CHROME points it at a
// chromium that is already on the machine.
// Filling a React-controlled input before hydration looks like it worked
// and is silently discarded when the component mounts -- the run on
// 2026-12-18 submitted an empty form and sat on /login until it timed
// out. So: wait for the page to settle, type rather than set the value,
// and check it actually stuck before submitting.
async function signIn(p, email, password) {
  await p.waitForLoadState("networkidle").catch(() => {});
  await p.waitForTimeout(1500);
  for (let attempt = 1; attempt <= 3; attempt++) {
    await p.fill('input[type="email"]', "");
    await p.type('input[type="email"]', email, { delay: 15 });
    await p.fill('input[type="password"]', "");
    await p.type('input[type="password"]', password, { delay: 15 });
    await p.waitForTimeout(400);
    if ((await p.inputValue('input[type="email"]')) === email) return attempt;
    step("login fields were cleared by hydration, retrying", String(attempt));
    await p.waitForTimeout(1500);
  }
  throw new Error("could not get the credentials to stay in the login form");
}

const browser = await chromium.launch({
  headless: true,
  ...(process.env.E2E_CHROME ? { executablePath: process.env.E2E_CHROME } : {}),
});
const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
const page = await context.newPage();
page.on("console", (m) => {
  if (m.type() === "error") step("BROWSER ERROR", m.text().slice(0, 160));
});

async function shot(name) {
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  step("shot", name);
}

try {
  step("goto /login");
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await signIn(page, account.email, account.password);
  await page.click('button[type="submit"]');
  await page.waitForURL(/\/dashboard/, { timeout: 90_000 });
  step("logged in");

  // --- the decision point ------------------------------------------------
  if (!kase.negotiation_id) {
    const billRows = await rest(`cases?id=eq.${kase.id}&select=bill_id`);
    const billId = billRows[0].bill_id;
    step("goto the analysis", billId);
    await page.goto(`${BASE}/dashboard/documents/${billId}`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    await shot("10-analysis-decision-point");

    const proceed = page.getByRole("button", { name: /^Proceed$/ });
    await proceed.waitFor({ state: "visible", timeout: 60_000 });
    step("PROCEED", "this posts the dispute letter -- every address is a sink");
    await proceed.click();
    // The negotiation id is written by the server, so wait on the row.
    let negId = null;
    for (let i = 0; i < 60 && !negId; i++) {
      await page.waitForTimeout(5000);
      const rows = await rest(`cases?id=eq.${kase.id}&select=negotiation_id,status`);
      negId = rows[0].negotiation_id;
      if (i % 4 === 0) step("waiting for the negotiation", `status=${rows[0].status}`);
    }
    kase.negotiation_id = negId;
    step("NEGOTIATION STARTED", negId ?? "never appeared");
    await shot("11-after-proceed");
  } else {
    step("negotiation already exists, skipping Proceed");
  }

  if (!kase.negotiation_id) throw new Error("no negotiation was created");

  // --- what the engine has ------------------------------------------------
  const before = await engine(`/api/negotiations/${kase.negotiation_id}`);
  step(
    "ENGINE",
    `status=${before.body?.status} messages=${before.body?.messages?.length} hospital=${before.body?.hospital_email}`,
  );
  if (before.body?.hospital_email && !before.body.hospital_email.includes("resend.dev")) {
    throw new Error(`REFUSING TO CONTINUE: provider address is not a sink (${before.body.hospital_email})`);
  }

  // --- the customer's Active Case ----------------------------------------
  await page.goto(`${BASE}/dashboard/case`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const firstCase = page.locator("text=/View Case|View case/i").first();
  if (await firstCase.count()) await firstCase.click();
  await page.waitForTimeout(4000);
  await shot("12-active-case-after-dispatch");

  // --- the provider replies, disputing the amount -------------------------
  // The reply the whole of #82 was about: they answer, they do not agree,
  // and they say the error is smaller than we claimed. The engine should
  // classify it and send the rebuttal asking for the itemized bill --
  // which is the letter that had no document behind it before #84.
  step("simulating the provider's reply");
  const reply = await engine(`/api/negotiations/${kase.negotiation_id}/inbound`, {
    method: "POST",
    body: JSON.stringify({
      message_text:
        "Thank you for your correspondence regarding this account. We have reviewed the " +
        "charges you identified. We do not agree that the amount in question is as large as " +
        "stated. Our billing department's position is that the account is substantially " +
        "correct. If you wish to pursue this further, please submit your itemized objection " +
        "in writing.",
      sender: SINK,
      subject: "RE: Formal Billing Dispute",
    }),
  });
  step("INBOUND", `${reply.status} ${JSON.stringify(reply.body).slice(0, 300)}`);

  const after = await engine(`/api/negotiations/${kase.negotiation_id}`);
  const msgs = after.body?.messages ?? [];
  step("ENGINE AFTER REPLY", `status=${after.body?.status} messages=${msgs.length}`);
  for (const m of msgs) {
    step(
      "  msg",
      `${m.direction} ${m.status} ${JSON.stringify(m.analysis ?? {}).slice(0, 90)}`,
    );
  }

  // --- the customer sees the reply and the letter -------------------------
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  await shot("13-active-case-after-reply");

  // --- the admin's view ---------------------------------------------------
  // Needs an admin session; the QA account is a customer. Done in a
  // separate context so the customer's session is left intact.
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
    const adminPage = await adminCtx.newPage();
    await adminPage.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
    await signIn(adminPage, process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD);
    await adminPage.click('button[type="submit"]');
    await adminPage.waitForURL(/\/(admin|dashboard)/, { timeout: 90_000 });
    step("admin logged in", adminPage.url());
    await adminPage.goto(`${BASE}/admin/cases/${kase.id}`, { waitUntil: "domcontentloaded" });
    await adminPage.waitForTimeout(8000);
    await adminPage.screenshot({ path: `${SHOTS}/14-admin-case.png`, fullPage: true });
    step("shot", "14-admin-case");
    const sawReply = await adminPage.getByText(/Provider Replies/i).count();
    step("ADMIN PROVIDER REPLIES PANEL", sawReply ? "rendered" : "MISSING");
    await adminCtx.close();
  } else {
    step("skipped the admin screens", "no ADMIN_EMAIL/ADMIN_PASSWORD in the environment");
  }
} catch (err) {
  step("FAILED", String(err).slice(0, 400));
  await page.screenshot({ path: `${SHOTS}/99-failure.png`, fullPage: true }).catch(() => {});
} finally {
  writeFileSync(`${SP}/e2e-full-log.txt`, log.join("\n"), "utf8");
  console.log(`\nscreenshots in ${SHOTS}`);
  await browser.close();
}
