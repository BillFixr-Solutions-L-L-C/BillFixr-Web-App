// Picks up where _e2e.mjs stops: Proceed -> the provider replies with a
// lower bill -> it is locked -> checkout -> it opens. Asserts at each step.
//   node _e2e_checkout.mjs <corrected.pdf> [email|paper]
// The bill may be a photo, or several separated by commas (email only), as
// a billing office photographing its pages sends them.
// "email" posts to the engine's inbound webhook (what the mailbox poller
// feeds); "paper" uses the upload the admin panel calls.
// Same rules as _e2e.mjs: QA account only, every provider address a sink.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const spec = process.env.PLAYWRIGHT_MODULE ?? "playwright";
const mod = await import(spec.includes("/") ? pathToFileURL(spec).href : spec);
const { chromium } = mod.default ?? mod;
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SP = `${ROOT}/scripts/qa/.out`;
const [, , BILL, ROUTE = "email"] = process.argv;
const TYPES = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };
const FILES = BILL.split(",").map((p) => ({ name: basename(p), type: TYPES[extname(p).toLowerCase()], bytes: readFileSync(p) }));
if (ROUTE === "paper" && FILES.length > 1) throw new Error("paper takes one file");
const SHOTS = `${SP}/e2e-checkout-${ROUTE}`;
mkdirSync(SHOTS, { recursive: true });
const env = Object.fromEntries(readFileSync(`${ROOT}/.env.local`, "utf8").split(/\r?\n/).map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]));
const BASE = "https://www.billfixr.com", SINK = "delivered@resend.dev";
const acc = JSON.parse(readFileSync(`${SP}/qa-account.json`, "utf8"));
if (!acc.email.endsWith("@resend.dev")) throw new Error("not the QA account");
const log = [];
const say = (n, d = "") => { const l = `[${new Date().toISOString().slice(11, 19)}] ${n}  ${d}`; console.log(l); log.push(l); };
let bad = 0;
const check = (n, ok, d = "") => { if (!ok) bad++; say(ok ? "PASS" : "FAIL", `${n}${d !== "" ? "  -> " + d : ""}`); };
const db = async (p) => (await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${p}`, { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` } })).json();
const eng = async (p, init = {}) => { const r = await fetch(env.AUTOMATION_ENGINE_BASE_URL.replace(/\/$/, "") + p, { ...init, headers: { "X-API-Key": env.AUTOMATION_ENGINE_API_KEY, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(240000) }); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t.slice(0, 300); } return { status: r.status, body: b }; };

const getCase = async () => (await db(`cases?user_id=eq.${acc.userId}&select=*&order=created_at.desc&limit=1`))[0];
let kase = await getCase();
if (!kase) { console.error("no case yet"); process.exit(1); }
const [bill] = await db(`bills?id=eq.${kase.bill_id}&select=*`);
// Refuse to post a letter to anything that is not a sink.
const mails = JSON.stringify([bill, kase]).match(/[\w.+-]+@[\w.-]+\.\w+/g) ?? [];
const outside = [...new Set(mails)].filter((m) => !m.endsWith("resend.dev") && m !== "advocate@billfixr.com");
say("addresses on the bill and case", [...new Set(mails)].join(", "));
if (outside.length) { console.error("REFUSING, not sinks:", outside); process.exit(1); }

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 1100 } })).newPage();
page.on("response", (r) => { if (r.url().startsWith(BASE + "/api/") && r.status() >= 400) say("HTTP", `${r.status()} ${r.url().replace(BASE, "")}`); });
const shot = (n) => page.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true });
const text = async () => (await page.locator("body").innerText()).replace(/\s+/g, " ");
const status = async (p) => page.evaluate(async (u) => { const r = await fetch(u); const b = await r.arrayBuffer(); return { s: r.status, t: r.headers.get("content-type"), n: b.byteLength }; }, p);
async function openCase() {
  await page.goto(`${BASE}/dashboard/case`, { waitUntil: "domcontentloaded" });
  const row = page.getByText(bill.filename).first();
  await row.waitFor({ timeout: 30000 });
  const answered = page.waitForResponse((r) => r.url().includes("/negotiation"), { timeout: 45000 }).catch(() => null);
  const menu = page.locator("table button").first();
  if (await menu.count()) await menu.click(); else await row.click();
  const view = page.getByText(/View Your Case|View Case/i).first();
  if (await view.waitFor({ timeout: 2500 }).then(() => true, () => false)) await view.click();
  await answered; await page.waitForTimeout(2500);
}
try {
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" }); await page.waitForTimeout(1500);
  await page.type('input[type="email"]', acc.email); await page.type('input[type="password"]', acc.password);
  await page.click('button[type="submit"]'); await page.waitForURL(/\/dashboard/, { timeout: 60000 });

  if (!kase.negotiation_id) {
    await page.goto(`${BASE}/dashboard/documents/${kase.bill_id}`, { waitUntil: "domcontentloaded" });
    const go = page.getByRole("button", { name: /^Proceed$/ }); await go.waitFor({ timeout: 60000 });
    await page.waitForTimeout(1500); await go.click();
    for (let i = 0; i < 50 && !kase.negotiation_id; i++) { await page.waitForTimeout(5000); kase = await getCase(); }
    await shot("1-after-proceed");
  }
  check("dispute started", !!kase.negotiation_id, `${kase.status} ${kase.negotiation_id}`);
  let neg = (await eng(`/api/negotiations/${kase.negotiation_id}`)).body;
  check("letter went to the test address", neg.hospital_email === SINK, neg.hospital_email);
  check("letter sent", neg.messages.some((m) => m.direction === "OUTBOUND" && m.status === "SENT"), neg.status);
  say("engine money", JSON.stringify({ orig: neg.original_balance_due, total: neg.total_billed, offer: neg.current_offer, rate: neg.completion_fee_rate }));
  await openCase(); await shot("2-waiting");
  const pdf = `/api/dashboard/cases/${kase.id}/revised-bill/pdf`;

  if (!neg.revised_bill_has_pdf && !neg.messages.some((m) => m.direction === "INBOUND" && m.attachments?.length)) {
    const words = "We have completed our review and corrected the account. The new bill is attached.";
    let r;
    if (ROUTE !== "paper") r = await eng("/api/webhooks/inbound-email", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: SINK, subject: `RE: Dispute [${neg.tracking_code}]`, text: words, message_id: `<qa-${Date.now()}@resend.dev>`, attachments: FILES.map((f) => ({ filename: f.name, content_type: f.type, content: f.bytes.toString("base64") })) }) });
    else { const f = new FormData(); f.append("reply_text", words); f.append("file_kind", "bill"); f.append("file", new Blob([FILES[0].bytes], { type: FILES[0].type }), FILES[0].name); r = await eng(`/api/negotiations/${neg.id}/reply/upload`, { method: "POST", body: f }); }
    say("REPLY", `${r.status} ${JSON.stringify({ ...r.body, negotiation: undefined }).slice(0, 400)}`);
    check("reply accepted", r.status === 200);
  }
  neg = (await eng(`/api/negotiations/${neg.id}`)).body;
  say("engine", JSON.stringify({ status: neg.status, settled: neg.settled_amount, fee: neg.completion_fee, bill: neg.revised_bill_available, file: neg.revised_bill_has_pdf, held: neg.held_for_review_reason }));
  // "same": the provider sent the ORIGINAL bill back. Nothing saved, so no
  // fee, and the customer can open it.
  if (ROUTE === "same") {
    check("no fee asked for", !neg.completion_fee && neg.status !== "AWAITING_COMPLETION_FEE", neg.status);
    await openCase(); await shot("3-reply"); const body = await text();
    check("no checkout button", !/Check and Proceed/.test(body)); check("not stuck on 'confirming'", !/confirming what this bill saves/.test(body));
    const m = neg.messages.filter((x) => x.direction === "INBOUND").at(-1), a = await status(`/api/dashboard/cases/${kase.id}/replies/${m.id}/attachments/0`);
    check("customer can open what was sent", a.s === 200, JSON.stringify(a)); say("screen", body.slice(body.indexOf("Back to cases"), body.indexOf("Back to cases") + 700));
    throw new Error("done");
  }
  check("engine priced it at $2,450", Number(neg.settled_amount) === 2450, neg.settled_amount);
  check("engine asks for the fee", neg.status === "AWAITING_COMPLETION_FEE", neg.status);
  check("engine kept the bill file", !!neg.revised_bill_has_pdf);

  await openCase(); await shot("3-reply");
  let t = await text();
  check("customer sees the reply", /provider('s)? (reply|response)/i.test(t));
  check("bill shown as locked", /Unlocks once the success fee is paid/.test(t));
  check("not stuck on 'confirming'", !/confirming what this bill saves/.test(t));
  let f = await status(pdf); check("bill can't be opened before paying", f.s >= 400, JSON.stringify(f));
  for (const m of neg.messages.filter((m) => m.direction === "INBOUND")) { const a = await status(`/api/dashboard/cases/${kase.id}/replies/${m.id}/attachments/0`); check("nor through the reply", a.s >= 400, JSON.stringify(a)); }

  // The New Bill row itself has to lead to paying for it (2026-12-30).
  const open = page.getByRole("button", { name: "Pay to open" });
  check("New Bill row can be clicked", (await open.count()) === 1, await open.count());
  await open.first().click({ timeout: 20000 });
  await page.waitForTimeout(2500); await shot("4-checkout"); t = await text();
  say("checkout text", (t.match(/OVER ?BILLED.{0,220}/i) ?? [t.slice(-300)])[0]);
  await page.getByRole("button", { name: "Pay with Card" }).click();
  const card = page.frameLocator('iframe[title*="payment" i], iframe[name^="__privateStripeFrame"]').first();
  await card.locator('[name="number"]').waitFor({ timeout: 90000 });
  t = await text(); const shown = t.match(/\$[\d,]+\.\d\d/g); say("amounts on the payment screen", String(shown));
  await card.locator('[name="number"]').fill("4242424242424242"); await card.locator('[name="expiry"]').fill("12/34"); await card.locator('[name="cvc"]').fill("123");
  const zip = card.locator('[name="postalCode"]'); if (await zip.isVisible().catch(() => false)) await zip.fill("05401");
  await shot("5-card");
  await page.getByRole("button", { name: /Confirm Payment/i }).click();
  await page.getByText("Payment Successful").waitFor({ timeout: 90000 }); check("payment successful screen", true);
  const viewer = page.getByRole("dialog", { name: "New Bill" });
  const opened = await viewer.waitFor({ timeout: 10000 }).then(() => true, () => false);
  check("the bill opens by itself", opened);
  if (opened) {
    const src = await viewer.locator("iframe").getAttribute("src"), shownBill = await status(src);
    check("and it is the bill that was paid for", src === pdf && shownBill.s === 200 && (FILES.length > 1 ? shownBill.n > 1000 : shownBill.n === FILES[0].bytes.length), `${src} ${JSON.stringify(shownBill)}`);
    await page.waitForTimeout(3000); await shot("6-paid");
    await viewer.getByRole("button", { name: "Close" }).click();
    await shot("6b-closed");
    await page.getByRole("button", { name: "Open your new bill" }).click();
    check("it can be opened again", await viewer.waitFor({ timeout: 5000 }).then(() => true, () => false));
  }
  const pays = await db(`payment_records?user_id=eq.${acc.userId}&select=*&order=created_at`);
  for (const p of pays) say("payment", JSON.stringify({ type: p.type, amount: p.amount, status: p.status }));
  check("exactly one paid success fee", pays.filter((p) => p.case_id === kase.id && /success/.test(p.type) && p.status === "paid").length === 1);
  f = await status(pdf); check("bill opens after paying", f.s === 200 && f.t.startsWith(FILES.length > 1 ? "application/pdf" : FILES[0].type) && f.n > 1000, JSON.stringify(f));
  kase = await getCase(); neg = (await eng(`/api/negotiations/${neg.id}`)).body;
  check("engine marks it paid", !!neg.completion_paid, neg.status);
  say("case", JSON.stringify({ status: kase.status, savings: kase.savings_found, adjusted: kase.adjusted_total }));
  await page.goto(`${BASE}/dashboard/case`, { waitUntil: "networkidle" }); await shot("7-after");
  await page.goto(`${BASE}/dashboard/completed`, { waitUntil: "networkidle" }).catch(() => {}); await page.waitForTimeout(2000); await shot("8-completed"); check("listed under Completed Case", (await text()).includes(bill.filename));
} catch (e) { if (e.message !== "done") check("run finished", false, String(e).slice(0, 400)); await shot("99-failure").catch(() => {}); }
finally { say("FAILURES", String(bad)); writeFileSync(`${SHOTS}/log.txt`, log.join("\n")); await browser.close(); }
