// Applies supabase/migrations/20261230000000_staff_access_follows_the_role.sql.
//
// Safe to apply BEFORE the code that goes with it: the running build only
// reads less. It MUST go in first, because the new code asks for
// can_manage_roles() and staff_assignments.
//
// Read-only without --apply. PG_MODULE may point at a `pg` install.
import fs from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
const spec = process.env.PG_MODULE ?? "pg";
const mod = await import(spec.includes("/") ? pathToFileURL(spec).href : spec);
const pg = mod.default ?? mod;
const url = process.env.TARGET_URL ?? fs.readFileSync(".env.local", "utf8").match(/^DIRECT_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const db = new pg.Client({ connectionString: url, ssl: /127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
await db.connect();
const show = async (when) => {
  const { rows: pol } = await db.query("select schemaname s, tablename t, policyname p, md5(coalesce(qual,'') || '|' || coalesce(with_check,'')) h from pg_policies where schemaname in ('public','storage') order by 1,2,3");
  const { rows: staff } = await db.query("select coalesce(r.name,'(no role)') role, p.status, count(*)::int n from profiles p left join roles r on r.id=p.role_id where p.role='admin' group by 1,2 order by 1");
  const { rows: fn } = await db.query("select proname from pg_proc where pronamespace='public'::regnamespace and proname in ('can_manage_roles','staff_role_id','assigned_customers') order by 1");
  console.log(when, "| policies", pol.length, "| staff", staff.map((s) => `${s.n} ${s.role} (${s.status})`).join(", "), "| new functions", fn.map((f) => f.proname).join(", ") || "none");
  if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, pol.map((x) => `${x.s}.${x.t} ${x.p} ${x.h}`).join("\n"));
};
await show("before");
if (process.argv.includes("--apply")) {
  const sql = fs.readFileSync(fileURLToPath(new URL("../../supabase/migrations/20261230000000_staff_access_follows_the_role.sql", import.meta.url)), "utf8");
  await db.query("begin");
  try { await db.query("set local lock_timeout='5s'"); await db.query(sql); await db.query("commit"); } catch (e) { await db.query("rollback"); console.error("rolled back:", e.message); process.exit(1); }
  await db.query("notify pgrst, 'reload schema'");
  await show("after");
}
await db.end();
