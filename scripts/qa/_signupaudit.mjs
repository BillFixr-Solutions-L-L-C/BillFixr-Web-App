// Separates the real registrations from the ones that never were.
//
// Measured 2026-12-18: 600 accounts, 555 of which never confirmed the
// address and never signed in, arriving at a flat 10-25 a day across
// every hour of the clock. The rows are not the problem -- each of those
// sent a confirmation email from billfixr.com to an address that may not
// exist, which spends the sending reputation the hospital appeal letters
// depend on.
//
// This exists because the re-engagement email Segun asked for is aimed at
// "registered but never used", and on today's data that list is 593
// people of whom at most 45 are real. Mailing it as it stands would be a
// bulk send, from the letter-sending domain, mostly to addresses nobody
// has ever proved exist. So the list gets cleaned before it gets mailed.
//
// READ-ONLY unless --apply is passed, and even then it only deletes
// accounts matching EVERY condition below. It writes the full record to
// scripts/qa/.out/ before touching anything.
import { fileURLToPath } from "node:url";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SP = `${ROOT}/scripts/qa/.out`;
mkdirSync(SP, { recursive: true });

const env = Object.fromEntries(
  readFileSync(`${ROOT}/.env.local`, "utf8")
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
);
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const APPLY = process.argv.includes("--apply");
// An unconfirmed account younger than this may simply be someone who has
// not opened their email yet. Seven days is well past any honest delay.
const STALE_DAYS = Number(process.argv.find((a) => a.startsWith("--days="))?.split("=")[1] ?? 7);

// --- gather ---------------------------------------------------------------

let page = 1;
let users = [];
while (page <= 25) {
  const res = await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/admin/users?page=${page}&per_page=200`, {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` },
  });
  const body = await res.json();
  const batch = body.users ?? [];
  users = users.concat(batch);
  if (batch.length < 200) break;
  page += 1;
}

const { data: cases } = await db.from("cases").select("user_id");
const { data: bills } = await db.from("bills").select("user_id");
const everUsed = new Set([...(cases ?? []), ...(bills ?? [])].map((r) => r.user_id));

const cutoff = Date.now() - STALE_DAYS * 86_400_000;

// Every condition must hold. Any one of them failing means this might be
// a real person, and a real person's account is not ours to delete.
const deletable = [];
const keep = [];
for (const u of users) {
  const reasons = [];
  if (u.email_confirmed_at) reasons.push("confirmed their address");
  if (u.last_sign_in_at) reasons.push("has signed in");
  if (everUsed.has(u.id)) reasons.push("has a bill or a case");
  if (Date.parse(u.created_at) > cutoff) reasons.push(`registered within ${STALE_DAYS} days`);
  if (reasons.length) keep.push({ id: u.id, reasons });
  else deletable.push({ id: u.id, email: u.email, created_at: u.created_at });
}

// --- report ---------------------------------------------------------------

const confirmed = users.filter((u) => u.email_confirmed_at).length;
console.log(`accounts:                 ${users.length}`);
console.log(`  confirmed an address:   ${confirmed}`);
console.log(`  never confirmed:        ${users.length - confirmed}`);
console.log(`  ever made a bill/case:  ${[...everUsed].length}`);
console.log("");
console.log(`unconfirmed, never signed in, nothing created, older than ${STALE_DAYS}d: ${deletable.length}`);
console.log(`kept for at least one reason:                                              ${keep.length}`);
console.log("");
// The mailable list, which is the point of the exercise.
const mailable = users.filter((u) => u.email_confirmed_at && !everUsed.has(u.id));
console.log(`confirmed but never used the service (the re-engagement list): ${mailable.length}`);

const record = {
  taken_at: new Date().toISOString(),
  stale_days: STALE_DAYS,
  totals: { accounts: users.length, confirmed, deletable: deletable.length, mailable: mailable.length },
  deletable,
  mailable: mailable.map((u) => ({ id: u.id, created_at: u.created_at })),
};
const out = `${SP}/signup-audit-${Date.now()}.json`;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(`\nrecord written: ${out}`);

if (!APPLY) {
  console.log("\nread-only. pass --apply to delete the accounts listed above.");
  process.exit(0);
}

// --- apply -----------------------------------------------------------------

// A second guard, independent of the loop above: if this ever selected
// an account that had done anything at all, stop rather than delete it.
for (const row of deletable) {
  if (everUsed.has(row.id)) {
    console.error(`refusing: ${row.id} appears in the used set after all`);
    process.exit(1);
  }
}

let removed = 0;
let failed = 0;
for (const row of deletable) {
  const res = await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/admin/users/${row.id}`, {
    method: "DELETE",
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (res.ok) removed += 1;
  else {
    failed += 1;
    console.error(`  failed ${row.id}: ${res.status} ${(await res.text()).slice(0, 120)}`);
  }
}
console.log(`\ndeleted ${removed}, failed ${failed}. record of what was removed: ${out}`);
