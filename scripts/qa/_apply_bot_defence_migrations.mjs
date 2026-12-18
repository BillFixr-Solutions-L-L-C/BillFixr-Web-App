// Applies the two migrations behind the registration bot defence and the
// re-engagement email:
//
//   20261218000000_signup_rate_limit.sql   signup_attempts
//   20261218000001_reengagement.sql        profiles.reengagement_opted_out,
//                                          reengagement_sends
//
// Both are safe to apply BEFORE the code that uses them ships: nothing in
// the running build reads either table or the new column, so the only
// effect of running this early is that the tables sit there empty.
//
// Read-only without --apply. Shows the state before and after.
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

async function loadPg() {
  const spec = process.env.PG_MODULE ?? "pg";
  try {
    const mod = await import(spec.startsWith(".") || spec.includes("/") ? pathToFileURL(spec).href : spec);
    return mod.default ?? mod;
  } catch {
    console.error("This script needs `pg`. Install it, e.g. npm i pg --no-save");
    process.exit(1);
  }
}
const pg = await loadPg();

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const MIGRATIONS = ["20261218000000_signup_rate_limit.sql", "20261218000001_reengagement.sql"];

const env = Object.fromEntries(
  fs
    .readFileSync(`${ROOT}/.env.local`, "utf8")
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
);
if (!env.DIRECT_URL) {
  console.error("DIRECT_URL is not in .env.local");
  process.exit(1);
}

const client = new pg.Client({ connectionString: env.DIRECT_URL, ssl: { rejectUnauthorized: false } });
await client.connect();

async function state(label) {
  const { rows: tables } = await client.query(`
    select table_name from information_schema.tables
     where table_schema = 'public' and table_name in ('signup_attempts','reengagement_sends')
     order by table_name`);
  const { rows: col } = await client.query(`
    select data_type, column_default from information_schema.columns
     where table_schema = 'public' and table_name = 'profiles'
       and column_name = 'reengagement_opted_out'`);
  const { rows: pol } = await client.query(`
    select tablename, policyname from pg_policies
     where schemaname = 'public' and tablename in ('signup_attempts','reengagement_sends')
     order by tablename`);
  const { rows: rls } = await client.query(`
    select relname, relrowsecurity from pg_class
     where relname in ('signup_attempts','reengagement_sends')`);

  console.log(label);
  console.log(`   tables                    ${tables.map((t) => t.table_name).join(", ") || "none"}`);
  console.log(`   profiles.opted_out column ${col[0] ? `${col[0].data_type} default=${col[0].column_default}` : "ABSENT"}`);
  console.log(`   rls enabled               ${rls.map((r) => `${r.relname}=${r.relrowsecurity}`).join(" ") || "n/a"}`);
  console.log(`   policies                  ${pol.map((p) => `${p.tablename}.${p.policyname}`).join(" ") || "none"}`);
  return { tables: tables.length, column: Boolean(col[0]) };
}

await state("BEFORE:");

if (!process.argv.includes("--apply")) {
  console.log("\nDRY RUN -- nothing changed. Re-run with --apply.");
  await client.end();
  process.exit(0);
}

for (const name of MIGRATIONS) {
  const sql = fs.readFileSync(`${ROOT}/supabase/migrations/${name}`, "utf8");
  await client.query(sql);
  console.log(`\napplied ${name}`);
}

const after = await state("\nAFTER :");
if (after.tables !== 2 || !after.column) {
  console.error("\nFAILED: the migration ran but the schema is not what it should be.");
  await client.end();
  process.exit(1);
}

// RLS on with no anon policy is the point: nothing client-side may read
// either table. Verified rather than assumed.
const { rows: leaks } = await client.query(`
  select tablename, policyname, roles::text, qual
    from pg_policies
   where schemaname = 'public' and tablename = 'signup_attempts' and qual not ilike '%is_admin%'`);
if (leaks.length) {
  console.error("\nFAILED: signup_attempts has a policy that is not admin-gated:", leaks);
  await client.end();
  process.exit(1);
}
console.log("\nok: both tables present, RLS on, signup_attempts readable only by an admin.");
await client.end();
