// Applies supabase/migrations/20261222000000_every_reply_is_news.sql to
// production, and shows the state before and after.
//
// This one MUST go in before the code that reads it merges: four routes
// start selecting cases.last_provider_reply_at, and a select naming a
// column that does not exist fails the whole query, not just that field.
//
// The backfill sets the mark to now() for every case that has a
// negotiation, which deliberately suppresses announcements for replies
// that already arrived -- those were announced when they landed (or, for
// the bug this fixes, the first of them was). Without the backfill the
// first poll after deploy would re-announce every historical reply.
//
// Read-only without --apply.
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
const MIGRATION = "20261222000000_every_reply_is_news.sql";

const env = Object.fromEntries(
  fs
    .readFileSync(`${ROOT}/.env.local`, "utf8")
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
);

const sql = fs.readFileSync(`${ROOT}/supabase/migrations/${MIGRATION}`, "utf8");
if (!env.DIRECT_URL) {
  console.error("DIRECT_URL is not in .env.local");
  process.exit(1);
}

const client = new pg.Client({ connectionString: env.DIRECT_URL, ssl: { rejectUnauthorized: false } });
await client.connect();

async function state(label) {
  const { rows: col } = await client.query(`
    select data_type, is_nullable, column_default
      from information_schema.columns
     where table_schema = 'public' and table_name = 'cases'
       and column_name = 'last_provider_reply_at'`);
  const { rows: counts } = await client.query(`
    select count(*)::int as cases,
           count(*) filter (where negotiation_id is not null)::int as with_negotiation
      from public.cases`);
  let marked = null;
  if (col[0]) {
    const { rows } = await client.query(
      "select count(*) filter (where last_provider_reply_at is not null)::int as n from public.cases",
    );
    marked = rows[0].n;
  }
  console.log(label);
  console.log(`   column            ${col[0] ? `${col[0].data_type} nullable=${col[0].is_nullable} default=${col[0].column_default}` : "ABSENT"}`);
  console.log(`   cases / with negotiation   ${counts[0].cases} / ${counts[0].with_negotiation}`);
  console.log(`   mark set          ${marked === null ? "n/a" : marked}`);
  return { hasColumn: Boolean(col[0]), cases: counts[0].cases, withNegotiation: counts[0].with_negotiation, marked };
}

const before = await state("BEFORE:");

if (!process.argv.includes("--apply")) {
  console.log("\nDRY RUN -- nothing changed. Re-run with --apply.");
  await client.end();
  process.exit(0);
}

await client.query(sql);
const after = await state("\nAFTER :");

const problems = [];
if (!after.hasColumn) problems.push("the column is still absent");
if (after.cases !== before.cases) problems.push(`the case count moved: ${before.cases} -> ${after.cases}`);
if (after.marked !== before.withNegotiation) {
  problems.push(`marked ${after.marked} rows but ${before.withNegotiation} cases have a negotiation`);
}
console.log(problems.length === 0 ? "\nOK: column added, every negotiating case marked, no row added or lost." : `\nPROBLEM: ${problems.join("; ")}`);

await client.end();
