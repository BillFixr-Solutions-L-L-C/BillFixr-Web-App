// The completed-case screens: the list, a row opened by clicking anywhere
// on it, and the full document record that a paid case promises.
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

const log = [];
const step = (n, d = "") => { const l = `${n}${d ? "  " + d : ""}`; console.log(l); log.push(l); };

const browser = await chromium.launch({ headless: true, executablePath: process.env.E2E_CHROME });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 1100 } })).newPage();

async function shot(name) {
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  step("shot", name);
}

try {
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(1500);
  for (let i = 0; i < 3; i++) {
    await page.fill('input[type="email"]', "");
    await page.type('input[type="email"]', account.email, { delay: 15 });
    await page.fill('input[type="password"]', "");
    await page.type('input[type="password"]', account.password, { delay: 15 });
    await page.waitForTimeout(400);
    if ((await page.inputValue('input[type="email"]')) === account.email) break;
    await page.waitForTimeout(1500);
  }
  await page.click('button[type="submit"]');
  await page.waitForURL(/\/dashboard/, { timeout: 90_000 });

  await page.goto(`${BASE}/dashboard/completed`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  await shot("22-completed-list");

  // The reported bug: the row was only clickable on the filename. Click
  // the PROVIDER cell -- dead space before #84 -- and see where it goes.
  const cells = page.locator("tbody tr").first().locator("td");
  const n = await cells.count();
  step("cells in the first row", String(n));
  if (n > 1) {
    await cells.nth(1).click();
    // Generous: the first hit of a dynamic route in dev has to compile,
    // and a 6s wait reported "did not navigate" when it simply had not
    // finished yet.
    await page.waitForURL(/completed\/[0-9a-f-]{8}/, { timeout: 90_000 }).catch(() => {});
    await page.waitForTimeout(5000);
    step("after clicking the provider cell", page.url());
  }
  await shot("23-completed-detail");

  const text = await page.locator("body").innerText();
  for (const want of ["Original Bill", "Analysis Generated", "Appeal Letter", "Follow Up Letter", "Provider Responses"]) {
    step(`completed case lists "${want}"`, text.includes(want) ? "yes" : "NO");
  }
  const views = await page.getByText(/View/).count();
  step("rows offering View", String(views));
} catch (err) {
  step("FAILED", String(err).slice(0, 400));
  await page.screenshot({ path: `${SHOTS}/98-failure.png`, fullPage: true }).catch(() => {});
} finally {
  writeFileSync(`${SP}/completed-screens-log.txt`, log.join("\n"), "utf8");
  await browser.close();
}
