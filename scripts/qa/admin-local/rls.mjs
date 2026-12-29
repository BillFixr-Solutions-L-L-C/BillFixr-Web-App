// What the DATABASE lets each role read and change, asked directly with
// that person's own session -- the pages are not involved. Expectations
// come from role_domain_access, so a policy that ignores it fails here.
import { createRequire } from "node:module";
import { W, root, SURL, db, ck, done } from "./lib.mjs";
const { createClient } = createRequire(root + "/package.json")("@supabase/supabase-js");
const slug = (n) => "adm-" + n.toLowerCase().replace(/\W+/g, "-");
const lv = (r, d) => W.matrix.find((x) => x.roles.name === r && x.domain === d)?.access_level ?? "none";
const must = (r) => { if (r.error) throw new Error(JSON.stringify(r.error)); return r.data; };
const signIn = async (key) => { const c = createClient(SURL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, { auth: { persistSession: false } }); must(await c.auth.signInWithPassword({ email: `${key}@example.test`, password: W.PASS })); return c; };
const all = async (c, t) => { const { data, error } = await c.from(t).select("*").limit(1000); return error ? [] : data; };
const { customer: A, spare: S } = W.users;

// A second customer with their own records, or "only assigned" proves nothing.
let sBill = (await db.from("bills").select("id").eq("user_id", S).maybeSingle()).data?.id;
if (!(await all(db, "follow_ups")).length) {
  if (sBill) { await db.from("cases").delete().eq("user_id", S); await db.from("payment_records").delete().eq("user_id", S); await db.from("support_tickets").delete().eq("user_id", S); await db.from("bills").delete().eq("user_id", S); }
  await db.storage.from("bills").upload(`${S}/spare.png`, Buffer.from("x"), { contentType: "image/png", upsert: true });
  sBill = must(await db.from("bills").insert({ user_id: S, filename: "spare.png", storage_url: `${S}/spare.png`, status: "analyzed" }).select().single()).id;
  const sCase = must(await db.from("cases").insert({ bill_id: sBill, user_id: S, status: "analyzed" }).select().single()).id;
  must(await db.from("payment_records").insert({ user_id: S, bill_id: sBill, type: "commitment_fee", amount: 5, status: "paid" }));
  must(await db.from("support_tickets").insert({ user_id: S, subject: "Spare ticket", message: "x" }));
  for (const [u, c] of [[S, sCase], [A, W.cases.plain]]) {
    must(await db.from("letter_events").insert({ id: "m-" + c, case_id: c, message_id: "m-" + c, type: "opened" }));
    must(await db.from("follow_ups").insert({ case_id: c, cadence_day: 3, scheduled_at: "2027-01-01T00:00:00Z" }));
  }
  must(await db.from("job_postings").insert({ title: "Closed role", location: "x", listing_description: "x", status: "closed" }));
}
await db.from("staff_assignments").delete().neq("staff_id", S);

const own = (c) => (r) => c.includes(r.user_id);
const caseOwner = new Map((await all(db, "cases")).map((c) => [c.id, c.user_id]));
const ticketOwner = new Map((await all(db, "support_tickets")).map((c) => [c.id, c.user_id]));
// table -> does this row belong to one of these customers?
const client = { bills: own, cases: own, case_documents: own, support_tickets: own, hipaa_authorizations: own, letter_events: (c) => (r) => c.includes(caseOwner.get(r.case_id)), follow_ups: (c) => (r) => c.includes(caseOwner.get(r.case_id)), chat_messages: (c) => (r) => c.includes(ticketOwner.get(r.ticket_id)) };
const truth = {};
for (const t of [...Object.keys(client), "profiles", "payment_records", "job_applications", "job_postings", "admin_activity_log", "notifications", "bill_extractions"]) truth[t] = await all(db, t);
for (const t of ["bills", "cases", "support_tickets", "letter_events", "follow_ups", "chat_messages", "payment_records", "job_applications"]) ck(`fixture: ${t} has rows`, truth[t].length > 0);

async function reads(label, c, me, { customers, everyone, finance, hr, system }) {
  for (const [t, belongs] of Object.entries(client)) { const want = truth[t].filter((r) => everyone || belongs(customers)(r)).length; const got = (await all(c, t)).length; ck(`${label} reads ${t}`, got === want, `${got}, should be ${want}`); }
  const people = await all(c, "profiles"); const want = truth.profiles.filter((p) => p.id === me || (p.role === "customer" ? everyone || customers.includes(p.id) : system)).length; ck(`${label} reads profiles`, people.length === want, `${people.length}, should be ${want}`);
  const n = async (t, w) => { const got = (await all(c, t)).length; ck(`${label} reads ${t}`, got === w, `${got}, should be ${w}`); };
  await n("payment_records", finance ? truth.payment_records.length : truth.payment_records.filter((r) => r.user_id === me).length);
  await n("job_applications", hr ? truth.job_applications.length : 0);
  await n("job_postings", hr ? truth.job_postings.length : truth.job_postings.filter((r) => r.status === "open").length);
  await n("notifications", truth.notifications.filter((r) => r.user_id === me).length);
  await n("bill_extractions", 0);
  for (const [who, path] of [[A, `${A}/bill-plain.png`], [S, `${S}/spare.png`]]) { const open = !(await c.storage.from("bills").createSignedUrl(path, 60)).error; const w = everyone || customers.includes(who); ck(`${label} opens ${who === A ? "first" : "second"} customer's file`, open === w, `open=${open}`); }
}

const superId = W.roles.find((r) => r.name === "Super Admin").id;
await Promise.all(W.roles.map(async ({ name, id: roleId }) => {
  const me = W.users[slug(name)]; const c = await signIn(slug(name)); const cd = lv(name, "client_data"); const sys = lv(name, "system");
  const scope = { customers: [], everyone: !["none", "assigned_only"].includes(cd), finance: lv(name, "finance") !== "none", hr: lv(name, "hr") !== "none", system: sys !== "none" };
  await reads(name, c, me, scope);
  const isSuper = name === "Super Admin"; const hit = (r) => Boolean(r.data?.length);
  // Their own row: name and presence yes, role no.
  ck(`${name} saves own name`, hit(await c.from("profiles").update({ name: "QA " + name, last_seen_at: new Date().toISOString() }).eq("id", me).select("id")));
  if (!isSuper) {
    ck(`${name} cannot make itself Super Admin`, !hit(await c.from("profiles").update({ role_id: superId }).eq("id", me).select("id")));
    ck(`${name} role unchanged`, (await db.from("profiles").select("role_id").eq("id", me).single()).data.role_id === roleId);
    ck(`${name} cannot make a customer an admin`, !hit(await c.from("profiles").update({ role: "admin", role_id: superId }).eq("id", S).select("id")));
    ck(`${name} cannot edit the permission table`, !hit(await c.from("role_domain_access").update({ access_level: "full" }).eq("role_id", roleId).select()));
    ck(`${name} cannot edit roles`, !hit(await c.from("roles").update({ can_manage_roles: true }).eq("id", roleId).select()));
    ck(`${name} cannot assign customers`, !hit(await c.from("staff_assignments").insert({ staff_id: me, customer_id: A }).select()));
  }
  ck(`${name} edits a customer only with full client data`, hit(await c.from("profiles").update({ city: "Burlington" }).eq("id", S).select("id")) === (cd === "full" || isSuper));
  ck(`${name} edits staff only with full system`, hit(await c.from("profiles").update({ status: "active" }).eq("id", W.users[slug(isSuper ? "HR Admin" : "Super Admin")]).select("id")) === (sys === "full"));
  ck(`${name} cannot log in another name`, Boolean((await c.from("admin_activity_log").insert({ actor_id: W.users[slug(isSuper ? "HR Admin" : "Super Admin")], actor_name: "x", action: "login" })).error));
  ck(`${name} logs its own sign-in`, !(await c.from("admin_activity_log").insert({ actor_id: me, actor_name: name, action: "login" })).error);
}));

// Contractor: Super Admin assigns one customer, and only that one appears.
const boss = await signIn(slug("Super Admin")); const con = await signIn("adm-contractor"); const conId = W.users["adm-contractor"];
must(await boss.from("staff_assignments").insert({ staff_id: conId, customer_id: A }));
await reads("Contractor with one customer", con, conId, { customers: [A] });
must(await boss.from("staff_assignments").delete().eq("staff_id", conId).eq("customer_id", A));
await reads("Contractor after removal", con, conId, { customers: [] });

// Suspending or demoting works on a session that is already open.
const supId = W.users["adm-support-admin"]; const sup = await signIn("adm-support-admin");
must(await db.from("profiles").update({ status: "suspended" }).eq("id", supId));
await reads("Suspended Support Admin", sup, supId, { customers: [] });
ck("Suspended Support Admin cannot reactivate itself", !(await sup.from("profiles").update({ status: "active" }).eq("id", supId).select("id")).data?.length);
must(await db.from("profiles").update({ status: "active", role: "customer" }).eq("id", supId));
truth.profiles = await all(db, "profiles"); await reads("Demoted Support Admin", sup, supId, { customers: [] });
must(await db.from("profiles").update({ role: "admin" }).eq("id", supId)); truth.profiles = await all(db, "profiles");

// Super Admin can still hand out a role; customers still have their own.
const hr = W.users["adm-hr-admin"]; const hrRole = W.roles.find((r) => r.name === "HR Admin").id;
ck("Super Admin changes a role", (await boss.from("profiles").update({ role_id: superId }).eq("id", hr).select("id")).data?.length === 1); must(await boss.from("profiles").update({ role_id: hrRole }).eq("id", hr));
const cust = await signIn("customer"); const t = truth.follow_ups; truth.follow_ups = []; await reads("Customer", cust, A, { customers: [A] }); truth.follow_ups = t;
ck("Customer cannot read follow-ups", (await all(cust, "follow_ups")).length === 0);
ck("Customer cannot become admin", !(await cust.from("profiles").update({ role: "admin", role_id: superId }).eq("id", A).select("id")).data?.length);
ck("Customer edits own address", (await cust.from("profiles").update({ city: "Burlington" }).eq("id", A).select("id")).data?.length === 1);
const tick = must(await cust.from("support_tickets").insert({ user_id: A, subject: "Who hears this", message: "x" }).select().single()).id;
const heard = must(await db.from("notifications").select("user_id").like("message", "%Who hears this%")).map((r) => r.user_id).sort();
const should = W.roles.filter((r) => lv(r.name, "client_data") === "full").map((r) => W.users[slug(r.name)]).sort();
ck("a new ticket reaches only staff who handle customers", heard.join() === should.join(), `${heard.length} of ${should.length}`);
await db.from("support_tickets").delete().eq("id", tick); await db.from("notifications").delete().like("message", "%Who hears this%");
// Writes the app makes with the person's own session.
const tk = must(await db.from("support_tickets").insert({ user_id: A, subject: "Rate me", message: "x", status: "resolved" }).select().single()).id;
ck("Customer rates a finished chat", (await cust.from("support_tickets").update({ chat_rating: 5 }).eq("id", tk).select("id")).data?.length === 1);
ck("Customer cannot rewrite the ticket while rating", !(await cust.from("support_tickets").update({ chat_rating: 5, subject: "changed" }).eq("id", tk).select("id")).data?.length);
ck("Support changes a ticket's status", (await sup.from("support_tickets").update({ status: "in_progress" }).eq("id", tk).select("id")).data?.length === 1);
ck("Contractor cannot change a ticket's status", !(await con.from("support_tickets").update({ status: "resolved" }).eq("id", tk).select("id")).data?.length);
await db.from("support_tickets").delete().eq("id", tk);
const nt = must(await db.from("notifications").insert({ user_id: A, type: "case_update", message: "probe" }).select().single()).id;
ck("Customer marks a notification read", (await cust.from("notifications").update({ read: true }).eq("id", nt).select("id")).data?.length === 1);
ck("Staff cannot touch a customer's notification", !(await boss.from("notifications").update({ read: false }).eq("id", nt).select("id")).data?.length);
await db.from("notifications").delete().eq("id", nt);
done("rls");
