// Screenshots the case screens that #84 changed, against a running app.
// E2E_BASE decides which app: production, or a local dev server pointed at
// the stub engine when the real one cannot be woken.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const chromium = (mod.default ?? mod).chromium;

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SP = `${ROOT}/scripts/qa/.out`;
const SHOTS = `${SP}/case-screens`;
mkdirSync(SHOTS, { recursive: true });
const BASE = process.env.E2E_BASE ?? "http://localhost:3000";
const account = JSON.parse(readFileSync(`${SP}/qa-account.json`, "utf8"));
const CASE_ID = process.env.QA_CASE_ID;

const log = [];
const step = (n, d = "") => {
  const line = `${n}${d ? "  " + d : ""}`;
  console.log(line);
  log.push(line);
};

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.E2E_CHROME,
});
const page = await (await browser.newContext({ viewport: { width: 1440, height: 1100 } })).newPage();
page.on("console", (m) => m.type() === "error" && step("BROWSER ERROR", m.text().slice(0, 160)));

async function signIn(email, password) {
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(1500);
  for (let i = 0; i < 3; i++) {
    await page.fill('input[type="email"]', "");
    await page.type('input[type="email"]', email, { delay: 15 });
    await page.fill('input[type="password"]', "");
    await page.type('input[type="password"]', password, { delay: 15 });
    await page.waitForTimeout(400);
    if ((await page.inputValue('input[type="email"]')) === email) break;
    await page.waitForTimeout(1500);
  }
  await page.click('button[type="submit"]');
  await page.waitForURL(/\/(dashboard|admin)/, { timeout: 90_000 });
}

async function shot(name) {
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  step("shot", name);
}

try {
  await signIn(account.email, account.password);
  step("logged in", page.url());

  // --- the customer's Active Case ---------------------------------------
  await page.goto(`${BASE}/dashboard/case`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  await shot("20-active-case-list");
  // The whole row is the control -- there is no button.
  const row = page.locator("tbody tr").first();
  if (await row.count()) {
    await row.click();
    await page.waitForTimeout(8000);
  }
  await shot("20b-active-case-detail");

  const rowText = await page.locator("body").innerText();
  for (const want of ["Follow Up Letter", "Appeal Letter", "Provider Response"]) {
    step(`active case mentions "${want}"`, rowText.includes(want) ? "yes" : "NO");
  }

  // --- the engine letter as a document ----------------------------------
  if (CASE_ID) {
    const url = `${BASE}/api/dashboard/cases/${CASE_ID}/engine-letter/msg-rebuttal-0001`;
    const r = await page.request.get(url);
    step("GET engine-letter (customer)", `${r.status()} ${r.headers()["content-type"]} ${(await r.body()).length}b`);
    const bad = await page.request.get(`${BASE}/api/dashboard/cases/${CASE_ID}/engine-letter/msg-reply-0001`);
    step("GET an INBOUND message as a letter", `${bad.status()} (404 is correct)`);
    const draft = await page.request.get(`${BASE}/api/dashboard/cases/${CASE_ID}/engine-letter/msg-notice-0001`);
    step("GET a SYSTEM notice as a letter", `${draft.status()} (404 is correct)`);
  }

  // --- completed case ----------------------------------------------------
  await page.goto(`${BASE}/dashboard/completed`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  await shot("21-completed-list");
} catch (err) {
  step("FAILED", String(err).slice(0, 400));
  await page.screenshot({ path: `${SHOTS}/99-failure.png`, fullPage: true }).catch(() => {});
} finally {
  writeFileSync(`${SP}/case-screens-log.txt`, log.join("\n"), "utf8");
  console.log(`\nscreenshots in ${SHOTS}`);
  await browser.close();
}
