// What each limited role sees on the home page, and assigning a customer
// to a contractor with the real checkbox.
import { W, B, db, ck, login, shot, until, chromium, done } from "./lib.mjs";
const b = await chromium.launch(); const A = W.users.customer;
await db.from("staff_assignments").delete().eq("customer_id", A);
const home = async (slug, { cases, revenue }) => { const { c, p } = await login(b, `adm-${slug}@example.test`); await p.goto(B + "/admin", { waitUntil: "load" }); const t = await p.locator("main").innerText(); ck(`${slug} home cases`, /Total Cases/.test(t) === cases, t.slice(0, 200)); ck(`${slug} home revenue`, /Total Revenue/.test(t) === revenue); await shot(p, "home-" + slug); return { c, p }; };
const [hr, sys, , , con] = await Promise.all([home("hr-admin", { cases: false, revenue: false }), home("system-admin", { cases: false, revenue: false }), home("finance-admin", { cases: true, revenue: true }), home("support-admin", { cases: true, revenue: W.matrix.some((m) => m.roles.name === "Support Admin" && m.domain === "finance" && m.access_level !== "none") }), home("contractor", { cases: true, revenue: false })]);
await sys.p.goto(B + "/admin/automation", { waitUntil: "load" }); ck("system admin still sees the pipeline", /Case #|[0-9a-f]{8}/.test(await sys.p.locator("main").innerText())); await shot(sys.p, "automation-system");
await sys.p.goto(B + "/admin/user-management", { waitUntil: "load" }); ck("system admin is not offered Add new admin", !(await sys.p.getByRole("button", { name: /Add new admin/ }).count()));
const listed = async () => { await con.p.goto(B + "/admin/users", { waitUntil: "load" }); return con.p.locator("main").innerText(); };
ck("contractor lists nobody", !/Jordan Taylor|Spare Customer/.test(await listed()));
const { p } = await login(b, "adm-super-admin@example.test"); await p.goto(B + "/admin/users/" + A, { waitUntil: "load" }); await p.waitForTimeout(1000); await p.getByRole("checkbox", { name: "QA Contractor" }).click(); await until(async () => (await db.from("staff_assignments").select("*").eq("customer_id", A)).data.length); await shot(p, "assign");
const t = await listed(); ck("contractor lists the assigned customer only", /Jordan Taylor/.test(t) && !/Spare Customer/.test(t), t.slice(0, 200));
for (const u of [`/admin/cases/${W.cases.plain}`, `/admin/cases/${W.cases.plain}/analysis`]) { const r = await con.p.goto(B + u, { waitUntil: "load" }); ck("contractor opens " + u.slice(-9), r.status() === 200 && !/Access restricted/.test(await con.p.locator("body").innerText())); }
await p.reload({ waitUntil: "load" }); await p.waitForTimeout(1000); ck("assignment is remembered", await p.getByRole("checkbox", { name: "QA Contractor" }).isChecked()); await p.getByRole("checkbox", { name: "QA Contractor" }).click(); ck("assignment removed", (await until(async () => (await db.from("staff_assignments").select("*").eq("customer_id", A)).data.length === 0)) === true);
await b.close(); done("access ui");
