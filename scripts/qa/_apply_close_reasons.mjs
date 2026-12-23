// Applies supabase/migrations/20261223000000_a_case_can_close_for_more_than_two_reasons.sql
// to production, and shows the state before and after.
//
// Three new columns on cases plus a backfill of the two endings that
// already existed. Safe to apply BEFORE the code that writes them merges
// -- the running build never mentions them -- and it MUST go in first,
// because closeNoResponse and closeDisputed start writing closed_reason
// the moment they deploy, and an update naming a column that does not
// exist fails the whole statement.
//
// The backfill reads the reason out of the status, which is where it used
// to live: `closed` meant non-response and `closed_no_errors` meant the
// provider disputed it. That mapping is only true for rows written before
// this migration, which is exactly the set being backfilled.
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
const MIGRATION = "20261223000000_a_case_can_close_for_more_than_two_reasons.sql";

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
  const { rows: cols } = await client.query(`
    select column_name, data_type
      from information_schema.columns
     where table_schema = 'public' and table_name = 'cases'
       and column_name in ('closed_reason', 'closed_note', 'closed_at')
     order by column_name`);
  const { rows: counts } = await client.query(`
    select count(*)::int as cases,
           count(*) filter (where status = 'closed')::int as closed,
           count(*) filter (where status = 'closed_no_errors')::int as closed_no_errors
      from public.cases`);
  let byReason = null;
  if (cols.length === 3) {
    const { rows } = await client.query(`
      select coalesce(closed_reason, '(null)') as reason, count(*)::int as n
        from public.cases group by 1 order by 2 desc`);
    byReason = rows;
  }
  console.log(label);
  console.log(`   columns           ${cols.length === 0 ? "ABSENT" : cols.map((c) => c.column_name).join(", ")}`);
  console.log(`   cases             ${counts[0].cases} (closed ${counts[0].closed}, closed_no_errors ${counts[0].closed_no_errors})`);
  console.log(`   by reason         ${byReason ? JSON.stringify(byReason) : "n/a"}`);
  return {
    columns: cols.length,
    cases: counts[0].cases,
    closed: counts[0].closed,
    closedNoErrors: counts[0].closed_no_errors,
  };
}

const before = await state("BEFORE:");

if (!process.argv.includes("--apply")) {
  console.log("\nDRY RUN -- nothing changed. Re-run with --apply.");
  await client.end();
  process.exit(0);
}

await client.query(sql);
const after = await state("\nAFTER :");

const { rows: reasons } = await client.query(`
  select closed_reason, count(*)::int as n
    from public.cases where closed_reason is not null group by 1 order by 1`);
const got = Object.fromEntries(reasons.map((r) => [r.closed_reason, r.n]));

const problems = [];
if (after.columns !== 3) problems.push(`expected 3 new columns, found ${after.columns}`);
if (after.cases !== before.cases) problems.push(`the case count moved: ${before.cases} -> ${after.cases}`);
if ((got.provider_no_response ?? 0) !== before.closed) {
  problems.push(`backfilled ${got.provider_no_response ?? 0} non-response closes but ${before.closed} cases are 'closed'`);
}
if ((got.provider_disputed ?? 0) !== before.closedNoErrors) {
  problems.push(`backfilled ${got.provider_disputed ?? 0} disputed closes but ${before.closedNoErrors} are 'closed_no_errors'`);
}
// An open case must not have acquired a reason.
const { rows: wrong } = await client.query(`
  select count(*)::int as n from public.cases
   where closed_reason is not null and status not in ('closed', 'closed_no_errors')`);
if (wrong[0].n > 0) problems.push(`${wrong[0].n} open cases were given a close reason`);

console.log(problems.length === 0 ? "\nOK: columns added, both existing endings backfilled, no open case touched." : `\nPROBLEM: ${problems.join("; ")}`);

await client.end();
