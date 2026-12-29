// Removes the throwaway end-to-end account and everything it created.
//
// Scoped to that one account by id -- it never touches a row belonging to
// anyone else -- and it records every row to a file before deleting, so a
// mistake is recoverable from the record. Read-only without --apply.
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

const { userId, email } = JSON.parse(readFileSync(`${SP}/qa-account.json`, "utf8"));
console.log(`target: ${email}  ${userId}`);

// Guard: refuse to run against anything that is not the QA sink address.
if (!email.endsWith("@resend.dev")) {
  console.error("refusing: the target is not a resend.dev sink address");
  process.exit(1);
}

const { data: bills } = await db.from("bills").select("*").eq("user_id", userId);
const billIds = (bills ?? []).map((b) => b.id);
const { data: cases } = await db.from("cases").select("*").eq("user_id", userId);
const caseIds = (cases ?? []).map((c) => c.id);
const { data: pays } = await db.from("payment_records").select("*").eq("user_id", userId);
const { data: notifications } = await db.from("notifications").select("*").eq("user_id", userId);
const inCases = caseIds.length ? caseIds : ["none"];
const { data: letterEvents } = await db.from("letter_events").select("*").in("case_id", inCases);
const { data: followUps } = await db.from("follow_ups").select("*").in("case_id", inCases);
const { data: extractions } = await db
  .from("bill_extractions")
  .select("bill_id")
  .in("bill_id", billIds.length ? billIds : ["none"]);

console.log(`  bills            ${billIds.length}`);
console.log(`  cases            ${caseIds.length}  (negotiations: ${(cases ?? []).filter((c) => c.negotiation_id).length})`);
console.log(`  payment_records  ${(pays ?? []).length}`);
console.log(`  bill_extractions ${(extractions ?? []).length}`);
console.log(`  notifications    ${(notifications ?? []).length}`);
console.log(`  letter_events    ${(letterEvents ?? []).length}`);
console.log(`  follow_ups       ${(followUps ?? []).length}`);
for (const c of cases ?? []) {
  console.log(`    case ${String(c.id).slice(0, 8)} status=${c.status} negotiation=${c.negotiation_id ?? "none"}`);
}

writeFileSync(
  `${SP}/qa-deleted-record.json`,
  JSON.stringify({ userId, email, bills, cases, pays, extractions, notifications, letterEvents, followUps }, null, 2),
  "utf8",
);
console.log(`\nrecorded everything to ${SP}/qa-deleted-record.json`);

if (!process.argv.includes("--apply")) {
  console.log("DRY RUN -- nothing deleted. Re-run with --apply.");
  process.exit(0);
}

// Children first: payment_records and bill_extractions reference bills,
// cases reference bills. Storage objects go before the rows that name them.
for (const bill of bills ?? []) {
  if (!bill.storage_url) continue;
  const { error } = await db.storage.from("bills").remove([bill.storage_url]);
  console.log(`storage ${bill.storage_url.slice(0, 40)}… ${error ? "FAILED: " + error.message : "removed"}`);
}

// Each step carries the ids it is scoped by, so it is skipped only when
// its own key list is empty. This used to be one `billIds.length` check
// covering every step, which also skipped notifications -- a user-keyed
// table -- and so could leave behind the very row that makes the cascade
// below fail.
const steps = [
  // letter_events and follow_ups both reference cases, so they go first.
  // follow_ups is the one that blocks: sending an appeal letter moves the
  // case to awaiting_response, which schedules follow-ups, so any run that
  // actually sends a letter leaves rows here. Deleting the case then fails
  // on follow_ups_case_id_fkey, and every later step fails behind it.
  ["letter_events", caseIds, () => db.from("letter_events").delete({ count: "exact" }).in("case_id", caseIds)],
  ["follow_ups", caseIds, () => db.from("follow_ups").delete({ count: "exact" }).in("case_id", caseIds)],
  // Scoped by user_id, not bill_id: a success_fee row carries case_id
  // with bill_id null, so keying on bills alone missed it and the case
  // delete then failed on payment_records_case_id_fkey.
  ["payment_records", [userId], () => db.from("payment_records").delete({ count: "exact" }).eq("user_id", userId)],
  ["bill_extractions", billIds, () => db.from("bill_extractions").delete({ count: "exact" }).in("bill_id", billIds)],
  ["cases", [userId], () => db.from("cases").delete({ count: "exact" }).eq("user_id", userId)],
  ["hipaa_authorizations", [userId], () => db.from("hipaa_authorizations").delete({ count: "exact" }).eq("user_id", userId)],
  ["bills", [userId], () => db.from("bills").delete({ count: "exact" }).eq("user_id", userId)],
  // notifications references profiles.id with ON DELETE NO ACTION, and
  // profiles.id references auth.users with ON DELETE CASCADE -- so one
  // notification left behind makes the cascade fail and the auth user
  // survives. On 2026-12-10 a single `letter_sent` row did exactly that:
  // every table above reported "deleted", and the last line said
  // "auth user: FAILED: Database error deleting user", which names
  // neither the table nor the constraint.
  ["notifications", [userId], () => db.from("notifications").delete({ count: "exact" }).eq("user_id", userId)],
];
for (const [name, keys, run] of steps) {
  if (keys.length === 0) {
    console.log(`${name}: skipped (nothing to key on)`);
    continue;
  }
  const { error, count } = await run();
  console.log(`${name}: ${error ? "FAILED: " + error.message : `deleted ${count}`}`);
}

const { error: userError } = await db.auth.admin.deleteUser(userId);
console.log(`auth user: ${userError ? "FAILED: " + userError.message : "deleted"}`);
if (userError) {
  // Supabase reports any cascade failure as the same opaque sentence, so
  // say where to look rather than leaving the next person to find it the
  // slow way. Anything referencing profiles with ON DELETE NO ACTION and
  // a row for this user will do it; notifications was the one that did.
  console.log(
    "  something still references this user. List the culprits with:\n" +
    "    select src.relname, att.attname, con.confdeltype from pg_constraint con\n" +
    "    join pg_class src on src.oid=con.conrelid\n" +
    "    join pg_class tgt on tgt.oid=con.confrelid\n" +
    "    join unnest(con.conkey) k(attnum) on true\n" +
    "    join pg_attribute att on att.attrelid=src.oid and att.attnum=k.attnum\n" +
    "    where con.contype='f' and tgt.relname='profiles';\n" +
    "  then add the table above, before the deleteUser call.",
  );
}

const { data: left } = await db.from("bills").select("id").eq("user_id", userId);
console.log(`\nbills remaining for that user: ${(left ?? []).length}`);
