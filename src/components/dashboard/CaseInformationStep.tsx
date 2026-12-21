"use client";

import { useEffect, useState } from "react";
import {
  describeMissing,
  isBlankOrNil,
  isNilSentinel,
  missingRequiredInformation,
  REQUIRED_LABELS,
} from "@/lib/requiredInformation";
import { useT } from "@/lib/i18n/client";
import LiveProgressSteps, { type ProgressStage } from "@/components/dashboard/LiveProgressSteps";

const READING_STAGES: readonly ProgressStage[] = [
  { label: "Connecting to AI reader...", afterMs: 0 },
  { label: "Reading bill pages & letterhead...", afterMs: 3_000 },
  { label: "Extracting hospital & billing details...", afterMs: 10_000 },
  { label: "Checking line items & totals...", afterMs: 22_000 },
];

// Editable fields on the step. Anything printed on the bill is filled in by
// /extract; anything it could not find is left empty and the box says so in
// its placeholder, so the user never faces a silently blank form.
//
// /extract reports a field it could not find as the literal string "NIL".
// That sentinel stops here: it is never written into the form's state, because
// a customer reading "NIL" in the Hospital Address box reads it as a value --
// reported on 2026-12-21. The box is empty and the placeholder explains why.
const FROM_BILL = [
  "clientName",
  "address",
  "clientHospitalNumber",
  "hospitalName",
  "billingManagerEmail",
  "hospitalAddress",
  "supportEmail",
  "billingPhone",
] as const satisfies readonly (keyof CaseInformation)[];

// Stages that mean "ask again", as opposed to "this document is not
// going to read". Includes extract_timeout so a cold-start or transient slow
// vision call retries automatically instead of giving up on the first attempt.
//
// engine_waking is still listed although the route no longer sends it. A
// deploy is not atomic: while one is rolling out, a browser holding the
// new bundle can be answered by the old route, and dropping the stage
// would turn that into the blank form this whole chain of fixes is about.
const RETRYABLE = new Set(["engine_busy", "engine_waking", "extract_timeout"]);

// Shown in a box the reader could not fill. A placeholder, not a value: it is
// grey, it does not survive a click into the field, and it is never saved.
const NOT_ON_BILL = "Not found on your bill \u2014 please add it";

// The two email fields are a different case: they are not printed on bills at
// all, so "not found on your bill" would be true and useless. These are what
// the Search by AI button is for.
const SEARCH_OR_TYPE = "Search by AI, or type it in";

function SparkIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3l1.9 4.9L19 9.8l-4.9 1.9L12 16.6l-1.9-4.9L5 9.8l5.1-1.9L12 3Z"
        fill="currentColor"
      />
      <path d="M18.5 15l.8 2.1 2.2.8-2.2.8-.8 2.1-.8-2.1-2.2-.8 2.2-.8.8-2.1Z" fill="currentColor" />
    </svg>
  );
}

export type CaseInformation = {
  clientName: string;
  email: string;
  address: string;
  clientHospitalNumber: string;
  hospitalName: string;
  billingManagerEmail: string;
  hospitalAddress: string;
  supportEmail: string;
  billingPhone: string;
};

type OtherMatch = {
  name: string;
  facilityType?: string | null;
  mailingAddress?: string | null;
  phone?: string | null;
  city?: string | null;
  state?: string | null;
};

// The engine's answer, as the find-contact route projects it.
type EngineRecord = {
  providerName?: string | null;
  phone?: string | null;
  mailingAddress?: string | null;
  // Where to POST a dispute, which is a different question from
  // mailingAddress -- that is where the provider is registered with CMS,
  // usually the clinic. For a hospital that publishes no billing email,
  // and most do not, this is the whole answer.
  billingAddress?: string | null;
  billingAddressSource?: string | null;
  billingAddressConfirmed?: boolean;
  billingAddressReason?: string | null;
  billingAddressIsRemitTo?: boolean;
  npi?: string | null;
  facilityType?: string | null;
  billingUrl?: string | null;
  notes?: string | null;
  verificationStatus?: string | null;
  otherMatches?: OtherMatch[];
};

type Field = {
  key: keyof CaseInformation;
  label: string;
  wide?: boolean;
  readOnly?: boolean;
  required?: boolean;
  // Figma places a "Search by AI" button beside the two email fields.
  searchable?: boolean;
};

// Everything is required except Email, which comes from the account and
// can't be edited here.
// Labels come from REQUIRED_LABELS rather than being repeated here: they
// were duplicated, so a rename could land on the form and not in the
// message that tells someone which field is still missing.
const PERSONAL: Field[] = [
  { key: "clientName", label: REQUIRED_LABELS.clientName, required: true },
  { key: "email", label: "Email", readOnly: true },
  { key: "address", label: REQUIRED_LABELS.address, wide: true, required: true },
  { key: "clientHospitalNumber", label: REQUIRED_LABELS.clientHospitalNumber, required: true },
];

const HOSPITAL: Field[] = [
  { key: "hospitalName", label: REQUIRED_LABELS.hospitalName, required: true },
  { key: "billingManagerEmail", label: REQUIRED_LABELS.billingManagerEmail, required: true, searchable: true },
  { key: "hospitalAddress", label: REQUIRED_LABELS.hospitalAddress, wide: true, required: true },
  { key: "supportEmail", label: REQUIRED_LABELS.supportEmail, required: true, searchable: true },
  { key: "billingPhone", label: REQUIRED_LABELS.billingPhone, required: true },
];

function placeholderFor(
  field: Field,
  notOnBill: ReadonlySet<keyof CaseInformation>,
): string | undefined {
  if (!notOnBill.has(field.key)) return undefined;
  return field.searchable ? SEARCH_OR_TYPE : NOT_ON_BILL;
}

function Section({
  title,
  fields,
  values,
  editing,
  onEdit,
  onChange,
  onSave,
  saving,
  onSearch,
  searchingKey,
  notFound,
  notOnBill,
  canSearch,
}: {
  title: string;
  fields: Field[];
  values: CaseInformation;
  editing: boolean;
  onEdit: () => void;
  onChange: (key: keyof CaseInformation, value: string) => void;
  onSave: () => void;
  saving: boolean;
  onSearch: (key: keyof CaseInformation) => void;
  searchingKey: keyof CaseInformation | null;
  // Fields whose lookup came back without an email. Asked for on
  // 2026-11-25: say so, and say they can fill it in themselves.
  notFound: ReadonlySet<keyof CaseInformation>;
  // Boxes the reader came back empty-handed on, which get the explanatory
  // placeholder. Separate from notFound, which is about an email lookup.
  notOnBill: ReadonlySet<keyof CaseInformation>;
  // Whether the lookup has enough to go on. One hospital name covers
  // facilities in different towns -- Matthew Walker is in both Nashville
  // and Smyrna -- so without an address the search picks the wrong one and
  // looks confident about it. The button waits for the address.
  canSearch: boolean;
}) {
  const t = useT();
  return (
    <section>
      <h2 className="font-serif text-2xl font-bold text-gray-900">{title}</h2>
      <div className="mt-5 grid gap-x-8 gap-y-5 sm:grid-cols-2">
        {fields.map((f) => (
          <div key={f.key} className={f.wide ? "sm:row-span-2" : undefined}>
            <label htmlFor={`info-${f.key}`} className="text-sm text-gray-600">
              {f.label}
              {f.required && <span className="ml-1 text-danger">*</span>}
            </label>
            {f.wide ? (
              <textarea
                id={`info-${f.key}`}
                rows={3}
                value={values[f.key]}
                readOnly={!editing || f.readOnly}
                placeholder={placeholderFor(f, notOnBill)}
                onChange={(e) => onChange(f.key, e.target.value)}
                className="mt-1 w-full rounded-xl border border-primary-200 px-4 py-2.5 text-sm text-primary-800 read-only:bg-gray-50 read-only:text-gray-500 focus:border-primary-400 focus:outline-none"
              />
            ) : (
              // Figma puts a "Search by AI" button immediately to the right
              // of the field it fills (the two email fields).
              <div className="mt-1 flex items-center gap-3">
                <input
                  id={`info-${f.key}`}
                  type="text"
                  value={values[f.key]}
                  readOnly={!editing || f.readOnly}
                  placeholder={placeholderFor(f, notOnBill)}
                  onChange={(e) => onChange(f.key, e.target.value)}
                  className="w-full min-w-0 rounded-xl border border-primary-200 px-4 py-2.5 text-sm text-primary-800 read-only:bg-gray-50 read-only:text-gray-500 focus:border-primary-400 focus:outline-none"
                />
                {f.searchable && (
                  <button
                    type="button"
                    onClick={() => onSearch(f.key)}
                    disabled={searchingKey === f.key || !canSearch}
                    title={canSearch ? undefined : "Add the hospital's address first"}
                    className="flex shrink-0 items-center gap-1.5 rounded-full border border-[#0f7545] px-4 py-2 text-xs font-semibold text-[#0f7545] hover:bg-primary-50 disabled:opacity-60"
                  >
                    <SparkIcon />
                    {searchingKey === f.key ? t("info.searching") : t("info.searchByAi")}
                  </button>
                )}
              </div>
            )}
            {f.searchable && !canSearch && (
              <p className="mt-1 text-xs text-gray-500">
                Add the hospital&apos;s address first — it&apos;s what tells two facilities with the
                same name apart.
              </p>
            )}
            {f.searchable && canSearch && notFound.has(f.key) && (
              // One sentence, not a report. A longer note that explained
              // what the lookup had and had not found used to live here
              // and was removed on 2026-11-18 for reading like a log
              // line; this says the outcome and what to do about it and
              // stops.
              <p className="mt-1 text-xs text-gray-500">{t("upload.emailNotFound")}</p>
            )}
          </div>
        ))}
      </div>
      <div className="mt-6 flex justify-center gap-4">
        <button
          type="button"
          onClick={onEdit}
          disabled={editing}
          className="rounded-full border border-gray-200 px-10 py-2.5 text-sm font-medium text-gray-500 hover:bg-gray-50 disabled:opacity-50"
        >
          {t("info.edit")}
        </button>
        <button
          type="button"
          onClick={onSave}
          disabled={!editing || saving}
          className="rounded-full bg-[#0f7545] px-10 py-2.5 text-sm font-semibold text-white hover:bg-primary-700 disabled:opacity-60"
        >
          {saving ? t("info.saving") : t("info.save")}
        </button>
      </div>
    </section>
  );
}

export default function CaseInformationStep({
  billId,
  initial,
  previews,
  onContinue,
}: {
  billId: string;
  initial: CaseInformation;
  previews: string[];
  onContinue: (saved?: CaseInformation) => void;
}) {
  const t = useT();
  // The sentinel is stripped on the way in as well as on the way out: a bill
  // saved before this fix, or one patched by anything other than the
  // information route, can still carry a literal "NIL" in the database.
  const [values, setValues] = useState<CaseInformation>(() =>
    Object.fromEntries(
      Object.entries(initial).map(([k, v]) => [k, isNilSentinel(v) ? "" : v]),
    ) as CaseInformation,
  );
  // Boxes the reader could not fill, which show NOT_ON_BILL as a placeholder.
  // Seeded from a stored sentinel so a returning customer still sees why the
  // box is empty; the reader adds to it below.
  const [notOnBill, setNotOnBill] = useState<ReadonlySet<keyof CaseInformation>>(
    () => new Set(FROM_BILL.filter((key) => isNilSentinel(initial[key]))),
  );
  const [editing, setEditing] = useState<"personal" | "hospital" | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState(false);
  const [reading, setReading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  const [searching, setSearching] = useState<keyof CaseInformation | null>(null);
  // Which email lookups came back with nothing. Per-field, because the
  // billing-manager address and the support address are looked up
  // separately and one can be found while the other is not.
  const [notFound, setNotFound] = useState<ReadonlySet<keyof CaseInformation>>(new Set());
  const [otherMatches, setOtherMatches] = useState<OtherMatch[]>([]);

  function markNotFound(key: keyof CaseInformation, missing: boolean) {
    setNotFound((current) => {
      if (current.has(key) === missing) return current;
      const next = new Set(current);
      if (missing) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  // Everything that IS printed on the bill is read off it as soon as the
  // step opens, so the customer corrects rather than types. Only blanks are
  // filled, and the two email fields are left out — see searchByAi.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      // The reader runs on a free tier that spins down when idle, so the
      // first attempt after a quiet spell finds it asleep and is answered
      // with "waking up" rather than a reading. That answer is what
      // starts it, so coming back shortly after is all it takes.
      //
      // Before this the step gave up on the first failure and left every
      // box blank, which is what a customer saw on 2026-11-22: a form it
      // had read nothing into, and no sign that anything had happened.
      let body: {
        fields?: Record<string, string>;
        hospitalDetailsFound?: boolean;
        stage?: string;
        error?: string;
      } | null = null;
      let lastErrorMsg: string | null = null;
      const forceRead = readAttempt > 0;
      // Four attempts, not three. Together with the route's own backoff
      // this keeps asking for about ninety seconds, which is what it
      // takes to ride out the free instance being recycled -- a ~30s
      // boot during which every request is answered 503. A run on
      // 2026-11-25 lost one upload in ten to exactly that, having given
      // up after 46s.
      for (let attempt = 0; attempt < 4 && !cancelled; attempt++) {
        const res = await fetch(`/api/dashboard/bills/${billId}/extract`, {
          method: "POST",
          ...(forceRead
            ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ force: true }) }
            : {}),
        }).catch(() => null);
        body = await res?.json().catch(() => null);
        if (res?.ok && body?.fields) break;
        if (typeof body?.error === "string" && body.error.trim()) {
          lastErrorMsg = body.error.trim();
        }
        // Retry when the engine is busy/waking/timed out or when a gateway
        // (Vercel/Render) returned a non-JSON 502/503/504 or dropped the socket.
        const stage = body?.stage ?? "";
        const transientGateway = !res || !body || res.status === 504;
        if (!RETRYABLE.has(stage) && !transientGateway) break;
        // Ten seconds between attempts. This was 12s when the route gave
        // up in 8s, then 5s when the waiting moved server-side; neither
        // covered a restart, because the route now returns in ~30s and
        // three of those plus 5s gaps still gave up inside the window.
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        body = null;
      }
      if (cancelled || !body?.fields) {
        if (!cancelled) {
          setReadError(
            lastErrorMsg ??
              "We couldn't read the hospital details off this bill automatically — click Edit to enter them.",
          );
          setReading(false);
        }
        return;
      }
      const fields = body.fields;
      const unread = new Set<keyof CaseInformation>();
      setValues((v) => {
        const next = { ...v };
        for (const key of FROM_BILL) {
          if (!isBlankOrNil(next[key])) continue;
          const raw = String(fields[key] ?? "").trim();
          // isBlankOrNil, not isNilSentinel: the reader can answer with "NIL",
          // with an empty string, or with nothing at all, and all three mean
          // the same thing to the person looking at the box.
          if (isBlankOrNil(raw)) unread.add(key);
          else next[key] = raw;
        }
        return next;
      });
      setNotOnBill((current) => {
        const next = new Set(current);
        for (const key of FROM_BILL) {
          if (unread.has(key)) next.add(key);
          else next.delete(key);
        }
        return next;
      });
      if (body.hospitalDetailsFound === false) {
        setReadError(
          "We couldn't find the hospital details on this bill — click Edit to enter them or try reading again.",
        );
      } else {
        setReadError(null);
      }
      setReading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [billId, readAttempt]);

  function retryReadingBill() {
    setReadError(null);
    setReading(true);
    setReadAttempt((n) => n + 1);
  }

  // What the engine answered, put in the boxes it belongs in.
  //
  // The app is a projection of the engine here. A lookup that finds no
  // published email is still a useful answer -- it carries the facility's
  // official name, its central billing address and its phone number from
  // the federal registry -- and all of that used to be fetched and thrown
  // away, which is why the button looked like it did nothing.
  //
  // Overwriting is the part to be careful about. A "listed" match came
  // from a name-prefix search of the registry, which is how a Smyrna bill
  // reached the Nashville campus; it may fill a blank box but must not
  // replace something the customer typed off their own bill. Only
  // "verified" -- a human-checked directory entry -- outranks what is
  // already there. Returns the labels of the boxes it changed.
  function applyEngineRecord(record: EngineRecord | undefined | null): string[] {
    if (!record) return [];
    const trusted = record.verificationStatus === "verified";
    const incoming: [keyof CaseInformation, string, string][] = [
      ["hospitalName", String(record.providerName ?? "").trim(), "the hospital name"],
      // The address the provider asks patients to post billing mail to
      // wins over the registry's. The registry holds where it is
      // REGISTERED with CMS, which for a health system is the clinic, not
      // the office that opens billing post -- a dispute sent there is
      // read by a receptionist, if at all.
      [
        "hospitalAddress",
        String(record.billingAddress ?? record.mailingAddress ?? "").trim(),
        "the billing address",
      ],
      ["billingPhone", String(record.phone ?? "").trim(), "the billing phone"],
    ];

    // Computed against the current values rather than inside the setState
    // updater: React does not run an updater synchronously, so collecting
    // the labels in there would return an empty list every time and the
    // note would never name a box.
    const changed: string[] = [];
    const patch: Partial<CaseInformation> = {};
    for (const [field, incomingValue, label] of incoming) {
      if (isBlankOrNil(incomingValue)) continue;
      const current = String(values[field] ?? "").trim();
      const hasRealCurrent = !isBlankOrNil(current);
      if (hasRealCurrent && !trusted) continue;
      if (current === incomingValue) continue;
      patch[field] = incomingValue;
      changed.push(label);
    }
    if (Array.isArray(record?.otherMatches) && record.otherMatches.length > 0) {
      setOtherMatches(record.otherMatches);
    }
    if (changed.length) setValues((v) => ({ ...v, ...patch }));
    return changed;
  }

  // The billing-manager and support addresses aren't printed on a bill, so
  // these buttons look the hospital up instead of reading the document.
  async function searchByAi(key: keyof CaseInformation) {
    // No address check here on purpose: the button is disabled on exactly
    // this condition, so a guard would be unreachable and untestable. The
    // route enforces the same rule where it can actually be reached, and
    // its 400 renders through the error path below.
    setSearching(key);
    // Clear last time's answer before asking again, or a lookup that now
    // succeeds leaves the "not found" line sitting under a filled box.
    markNotFound(key, false);

    const res = await fetch(`/api/dashboard/bills/${billId}/find-contact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Send what's on screen: the hospital name may have just been typed
      // and not saved yet, and that's what the lookup searches on.
      body: JSON.stringify({
        field: key,
        hospitalName: isBlankOrNil(values.hospitalName) ? "" : values.hospitalName,
        hospitalAddress: isBlankOrNil(values.hospitalAddress) ? "" : values.hospitalAddress,
      }),
    }).catch(() => null);
    const body = await res?.json().catch(() => null);
    setSearching(null);

    if (!res?.ok) {
      // Deliberately not marked as "not found": the lookup did not get to
      // answer, and telling someone no email exists because our own
      // request failed would be a different claim from the true one.
      return;
    }

    const found = String(body?.value ?? "").trim();
    if (!found) {
      // No email is the normal outcome, not a failure: the federal registry
      // covers essentially every US provider and has no email field at all,
      // and only 3 of the 16 hospitals in the curated directory publish
      // one. What does come back is a billing phone number and a postal
      // address, so those are still filled into the boxes they belong in.
      //
      // The lookup used to explain itself underneath the field -- whether
      // the hospital was found, whether it publishes an email, where to
      // post the letter instead. Removed on request 2026-11-18: it read
      // like a log line on a form. The fields it finds still fill
      // themselves in; nothing is said about the ones it does not.
      // Say so. The fields the lookup DID find still fill themselves in
      // below; what is new is that the customer is told the email is not
      // one of them, rather than being left to guess why the box stayed
      // empty after they pressed the button.
      markNotFound(key, true);
      applyEngineRecord(body?.fallback);
      return;
    }
    setValues((v) => (!isBlankOrNil(v[key]) ? v : { ...v, [key]: found }));
    // An email does not mean the rest of the record is uninteresting: the
    // same answer carries the registry's phone and billing address.
    applyEngineRecord(body?.fallback);
    // The route still reports where the address came from and whether it
    // could be confirmed (emailSource, emailConfirmed,
    // emailUnconfirmedReason). Nothing reads them here any more: the line
    // that named the source and flagged an unconfirmed address was the
    // one removed on 2026-11-18. The address is filled in either way, as
    // it was before -- what is gone is the sentence about it.
  }

  const missing = missingRequiredInformation({
    clientName: values.clientName,
    address: values.address,
    clientHospitalNumber: values.clientHospitalNumber,
    hospitalName: values.hospitalName,
    billingManagerEmail: values.billingManagerEmail,
    hospitalAddress: values.hospitalAddress,
    supportEmail: values.supportEmail,
    billingPhone: values.billingPhone,
  });

  function change(key: keyof CaseInformation, value: string) {
    setValues((v) => ({ ...v, [key]: value }));
    setSavedNote(false);
    if (readError) setReadError(null);
    // They are doing exactly what the line suggested, so it has served
    // its purpose and should not sit under an address they just typed.
    if (!isBlankOrNil(value)) markNotFound(key, false);
  }

  async function save(closeSection: boolean) {
    setSaving(true);
    setError(null);
    const payload = Object.fromEntries(
      Object.entries(values).map(([k, v]) => [k, isBlankOrNil(v) ? "" : v]),
    );
    const res = await fetch(`/api/dashboard/bills/${billId}/information`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    setSaving(false);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setError(body?.error ?? "We couldn't save your information. Please try again.");
      return false;
    }
    if (closeSection) setEditing(null);
    setSavedNote(true);
    return true;
  }

  return (
    <div className="space-y-10">
      {/* "of", not "off". Both are correct English -- reading a value off
          a document is idiomatic -- but the doubled letter reads as a typo
          on screen, and it was read as one. */}
      {reading && (
        <LiveProgressSteps
          key={readAttempt}
          heading={t("upload.readingDetails")}
          steps={READING_STAGES}
          compact
        />
      )}
      {!reading && readError && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-center gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-center text-sm text-amber-800"
        >
          <span>{readError}</span>
          <button
            type="button"
            onClick={retryReadingBill}
            className="rounded-full border border-amber-400 bg-white px-3.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100"
          >
            Try reading bill again
          </button>
        </div>
      )}

      <Section
        title={t("info.personal")}
        fields={PERSONAL}
        values={values}
        editing={editing === "personal"}
        onEdit={() => setEditing("personal")}
        onChange={change}
        onSave={() => save(true)}
        saving={saving && editing === "personal"}
        onSearch={searchByAi}
        searchingKey={searching}
        notFound={notFound}
        notOnBill={notOnBill}
        canSearch={!isBlankOrNil(values.hospitalAddress)}
      />

      <hr className="border-gray-200" />

      <Section
        title={t("info.hospital")}
        fields={HOSPITAL}
        values={values}
        editing={editing === "hospital"}
        onEdit={() => setEditing("hospital")}
        onChange={change}
        onSave={() => save(true)}
        saving={saving && editing === "hospital"}
        onSearch={searchByAi}
        searchingKey={searching}
        notFound={notFound}
        notOnBill={notOnBill}
        canSearch={!isBlankOrNil(values.hospitalAddress)}
      />

      {otherMatches.length > 0 && (
        <div className="rounded-2xl border border-primary-100 bg-primary-50/40 p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-primary-700">
            Multiple locations matched — confirm the right campus
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {otherMatches.map((match, idx) => (
              <div
                key={`${match.name}-${idx}`}
                className="flex items-start justify-between gap-3 rounded-xl bg-white p-3 text-xs shadow-xs"
              >
                <div className="min-w-0">
                  <p className="font-semibold text-gray-900">{match.name}</p>
                  {match.facilityType && <p className="text-gray-500">{match.facilityType}</p>}
                  {match.mailingAddress && <p className="mt-0.5 text-gray-600">{match.mailingAddress}</p>}
                  {match.phone && <p className="text-gray-500">{match.phone}</p>}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setValues((v) => ({
                      ...v,
                      hospitalName: match.name || v.hospitalName,
                      hospitalAddress: match.mailingAddress || v.hospitalAddress,
                      billingPhone: match.phone || v.billingPhone,
                    }));
                    setOtherMatches([]);
                    setSavedNote(false);
                  }}
                  className="shrink-0 rounded-full border border-[#0f7545] px-3 py-1 font-semibold text-[#0f7545] hover:bg-primary-50"
                >
                  Use this location
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {previews.length > 0 && (
        <div className="rounded-2xl bg-white p-6 shadow-sm">
          <div className="flex flex-wrap justify-center gap-5">
            {previews.map((src) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img key={src} src={src} alt="" className="h-60 w-auto rounded-lg border border-gray-100 object-cover" />
            ))}
          </div>
        </div>
      )}

      {error && <p className="text-center text-sm text-danger">{error}</p>}
      {savedNote && !error && <p className="text-center text-sm text-primary-600">{t("info.saved")}</p>}
      {missing.length > 0 && !error && (
        <p className="text-center text-sm text-accent-600">{describeMissing(missing)}</p>
      )}

      <div className="flex justify-center">
        <button
          type="button"
          onClick={async () => {
            if (await save(true)) onContinue(values);
          }}
          disabled={saving || missing.length > 0}
          title={missing.length > 0 ? describeMissing(missing) : undefined}
          className="rounded-full bg-[#0f7545] px-12 py-3 text-sm font-semibold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {saving ? t("info.saving") : t("info.saveInformation")}
        </button>
      </div>
    </div>
  );
}
