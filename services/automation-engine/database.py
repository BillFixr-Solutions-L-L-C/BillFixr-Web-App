"""
Database Layer for BillFixr Negotiations.
Persists negotiation sessions, audit records, hospital messages, and timeline events.

Two backends, one dialect:

    ENGINE_DATABASE_URL set    -> PostgreSQL via psycopg 3. Production.
    ENGINE_DATABASE_URL unset  -> SQLite at ENGINE_DB_PATH. Local dev, tests.

Postgres exists because this service's filesystem is not durable. A Render
free web service cannot have a disk at all, so ENGINE_DB_PATH is wiped on
every deploy and every spin-down. When that happens a hospital's reply
still arrives and engine/inbound_poller.py still parses its BFX- tracking
code, but get_negotiation finds nothing, the poller skips the message, and
the reply is dropped with no error anywhere. The negotiation row is the
only record that a letter was ever sent, so it has to outlive the
container.

Every statement below is written once, in SQLite's dialect with "?"
placeholders, and translated for Postgres by the wrappers in this module.
Do not write backend-specific SQL in the repository methods: the test suite
runs against both backends (see tests/conftest.py and the CI matrix), so
anything that only works on one of them fails there.
"""

import sqlite3
import base64
import json
import os
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from engine.payments import COMPLETION_FEE_RATE

DATABASE_URL = os.getenv("ENGINE_DATABASE_URL", "").strip()
POSTGRES = bool(DATABASE_URL)
# Postgres only. The engine's tables do NOT belong in `public`: Supabase
# exposes `public` through its Data API, so a table there is reachable with
# the anon key once that role has access -- and these two hold patient
# names, account numbers, bill amounts and the full text of every letter.
# A schema of its own is not exposed, and keeps the engine's tables from
# sitting among the web app's.
SCHEMA = os.getenv("ENGINE_DB_SCHEMA", "engine").strip() or "engine"
# Only consulted on SQLite. Kept as the fallback so a checkout with no
# environment at all still runs.
DB_PATH = os.getenv("ENGINE_DB_PATH") or os.path.join(os.path.dirname(__file__), "billfixrr.db")

if POSTGRES:
    import psycopg
    from psycopg.rows import dict_row


def _translate(sql: str) -> str:
    """Rewrites SQLite's ? placeholders as psycopg's %s.

    Refuses outright on a literal % rather than mangling it. psycopg reads
    % as the start of a placeholder whenever parameters are passed, so a
    LIKE pattern inlined into a statement here would fail at runtime on
    Postgres only -- pass it as a parameter instead.
    """
    if "%" in sql:
        raise ValueError("engine SQL must not contain a literal '%'; pass it as a parameter")
    return sql.replace("?", "%s")


def _ddl(sql: str) -> str:
    """Adjusts column types that do not mean the same thing in both backends.

    SQLite's REAL is a 64-bit float; Postgres's REAL is 32-bit, which is
    about seven significant digits -- enough to shift a five-figure bill by
    a cent. Every REAL here holds money, so Postgres gets the wide type.
    """
    if not POSTGRES:
        return sql
    return re.sub(r"\bREAL\b", "DOUBLE PRECISION", sql)


class _PgCursor:
    """The slice of the sqlite3 cursor API this module and server.py use."""

    def __init__(self, inner):
        self._inner = inner

    def execute(self, sql, params=()):
        self._inner.execute(_translate(sql), tuple(params))
        return self

    def fetchone(self):
        return self._inner.fetchone()

    def fetchall(self):
        return self._inner.fetchall()

    @property
    def rowcount(self):
        """How many rows the last statement touched.

        Part of DB-API and of the sqlite3 cursor this wrapper stands in
        for, and missing here until a conditional UPDATE needed it. The
        wrapper only ever carried the slice of the API that happened to
        be in use, so the gap showed up as an AttributeError on Postgres
        and nowhere else -- which, since production runs Postgres and the
        tests mostly run SQLite, means it would have been found in
        production had the Postgres suite not run it first.
        """
        return self._inner.rowcount


class _PgConnection:
    """Same, for the connection. dict_row makes rows behave like sqlite3.Row."""

    def __init__(self, inner):
        self._inner = inner

    def cursor(self):
        return _PgCursor(self._inner.cursor())

    def commit(self):
        self._inner.commit()

    def close(self):
        self._inner.close()


def get_connection():
    if POSTGRES:
        conn = psycopg.connect(DATABASE_URL, row_factory=dict_row)
        # Set per connection rather than passed as a libpq startup option:
        # this runs through Supabase's connection pooler, and whether a
        # pooler forwards startup options is its business, not something to
        # depend on. One extra round trip per connection, against the
        # certainty that nothing is ever created in or read from `public`.
        conn.execute(f"SET search_path TO {SCHEMA}, public")
        conn.commit()
        return _PgConnection(conn)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def _add_column(cursor, table: str, name: str, col_def: str) -> None:
    """Adds a column if it is missing, without aborting the transaction.

    On Postgres a failed statement poisons the whole transaction, so the
    try/except-and-carry-on that works on SQLite would take out every
    migration after the first already-present column.
    """
    col_def = _ddl(col_def)
    if POSTGRES:
        cursor.execute(f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {name} {col_def}")
        return
    try:
        cursor.execute(f"ALTER TABLE {table} ADD COLUMN {name} {col_def}")
    except sqlite3.OperationalError:
        pass

def init_db():
    conn = get_connection()
    cursor = conn.cursor()

    if POSTGRES:
        # Render overlaps the old and new instance during a deploy, and both
        # run this on import. Concurrent CREATE TABLE IF NOT EXISTS, and
        # concurrent ADD COLUMN IF NOT EXISTS, are both known Postgres races
        # that raise a duplicate-object error and would crash the booting
        # instance; the lock serialises them instead. Session-scoped, not
        # transaction-scoped, because init_db commits part-way through and a
        # transaction lock would be released before the migrations run. It
        # is freed when this connection closes at the end of init_db.
        cursor.execute("SELECT pg_advisory_lock(4116983205)")
        cursor.execute(f"CREATE SCHEMA IF NOT EXISTS {SCHEMA}")
        # Checked rather than assumed. If the search_path above did not
        # take, every table below would be created in `public` instead --
        # silently, and in the one schema that is reachable with the anon
        # key. Refusing to start is the only safe answer to that.
        where = cursor.execute("SELECT current_schema() AS name").fetchone()["name"]
        if where != SCHEMA:
            raise RuntimeError(
                f"engine tables would be created in '{where}', not '{SCHEMA}'. "
                "Refusing to start: a table in an exposed schema is reachable "
                "through the Supabase Data API."
            )

    # Table: negotiations
    cursor.execute(_ddl("""
    CREATE TABLE IF NOT EXISTS negotiations (
        id TEXT PRIMARY KEY,
        tracking_code TEXT UNIQUE NOT NULL,
        provider_name TEXT NOT NULL,
        patient_name TEXT NOT NULL,
        account_number TEXT NOT NULL,
        total_billed REAL NOT NULL,
        original_balance_due REAL NOT NULL,
        current_demanded_balance REAL NOT NULL,
        current_offer REAL NOT NULL,
        status TEXT NOT NULL,
        hospital_email TEXT,
        patient_email TEXT,
        audit_summary_json TEXT,
        hipaa_authorization_text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )
    """))

    # Table: negotiation_messages (timeline of outbound & inbound events)
    cursor.execute(_ddl("""
    CREATE TABLE IF NOT EXISTS negotiation_messages (
        id TEXT PRIMARY KEY,
        negotiation_id TEXT NOT NULL,
        direction TEXT NOT NULL, -- 'OUTBOUND' or 'INBOUND'
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        subject TEXT NOT NULL,
        content_markdown TEXT NOT NULL,
        analysis_json TEXT, -- AI classification, sentiment, extracted counter-offer
        proposed_action_json TEXT, -- AI recommended next counter or step
        status TEXT NOT NULL, -- 'DRAFT', 'SENT', 'RECEIVED', 'APPROVED', 'SUPERSEDED'
        created_at TEXT NOT NULL,
        FOREIGN KEY (negotiation_id) REFERENCES negotiations (id)
    )
    """))

    # Table: unmatched_replies
    #
    # A provider reply carrying a BFX- code the store has no negotiation
    # for. That should be impossible -- the engine only ever puts a code in
    # a letter it sent -- so it means the row is gone: wiped with the
    # container before ENGINE_DATABASE_URL was set, or restored from before
    # the letter went out.
    #
    # It exists for two reasons. The reply cannot be processed, and until
    # now the only trace of that was a log line; the readiness report even
    # says "nothing reports it". And the poller re-reads the latest fifteen
    # messages on EVERY run without marking anything seen, so an unmatched
    # reply that stays in the inbox logged the same error on every single
    # poll, forever. A row keyed by the message makes the log fire once and
    # leaves something queryable behind.
    cursor.execute(_ddl("""
    CREATE TABLE IF NOT EXISTS unmatched_replies (
        message_key TEXT PRIMARY KEY,
        tracking_code TEXT NOT NULL,
        sender TEXT NOT NULL,
        subject TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        times_seen INTEGER NOT NULL DEFAULT 1
    )
    """))

    # Self-growing reply-verified provider contact directory.
    # Populated automatically whenever a real hospital replies on a negotiation
    # thread, so future customers at that provider get an instant proven address.
    cursor.execute(_ddl("""
    CREATE TABLE IF NOT EXISTS verified_provider_contacts (
        provider_key TEXT PRIMARY KEY,
        provider_name TEXT NOT NULL,
        billing_email TEXT NOT NULL,
        npi TEXT,
        state TEXT,
        source TEXT NOT NULL DEFAULT 'reply_verified',
        verified_at TEXT NOT NULL
    )
    """))

    conn.commit()

    # Dynamic migrations for email threading and autopilot
    migration_cols_negotiations = [
        ("root_message_id", "TEXT"),
        ("last_message_id", "TEXT"),
        ("auto_pilot_enabled", "INTEGER DEFAULT 1"),
        ("payment_instructions_json", "TEXT"),
        ("support_email", "TEXT"),
        ("rescan_count", "INTEGER DEFAULT 0"),
        ("rescan_history_json", "TEXT"),
        ("admin_rerun_count", "INTEGER DEFAULT 0"),
        ("admin_rerun_history_json", "TEXT"),
        ("edit_history_json", "TEXT"),
        ("cadence_step", "INTEGER DEFAULT 0"),
        ("cadence_status", "TEXT DEFAULT 'IDLE'"),
        ("no_response_notice_draft", "TEXT"),
        ("closure_approved_by_admin", "INTEGER DEFAULT 0"),
        ("closed_reason", "TEXT"),
        ("admin_notes", "TEXT"),
        ("original_bill_breakdown_json", "TEXT"),
        # Payments and the revised bill (see engine/payments.py)
        ("commitment_paid", "INTEGER DEFAULT 0"),
        ("settled_amount", "REAL"),
        ("completion_fee", "REAL"),
        ("completion_paid", "INTEGER DEFAULT 0"),
        ("completion_paid_at", "TEXT"),
        ("revised_bill_markdown", "TEXT"),
        ("revised_bill_received_at", "TEXT"),
        ("revised_bill_pdf_path", "TEXT"),
        # The PDF itself, base64-encoded. revised_bill_pdf_path points into
        # the container filesystem, which on Render free is wiped on every
        # deploy and every spin-down -- so the path survived and the file did
        # not, and the one document the customer pays for answered 404. The
        # bytes live in the row for the same reason the row exists at all.
        ("revised_bill_pdf_b64", "TEXT"),
        # What those bytes actually are. A billing office that scans a
        # statement sends a PNG or a JPEG as often as a PDF, and the
        # serving route hard-coded application/pdf -- so an image bill
        # would download as a .pdf that opens in nothing, which is the
        # same "nothing is coming up" the customer already reported about
        # a different fault. Null on every row written before
        # 2026-12-23, which is read as a PDF because that is all the
        # poller then accepted.
        ("revised_bill_media_type", "TEXT"),
        ("revised_bill_check_json", "TEXT"),
        # Payment references from the web app's payment provider, and its fee rate for this case
        ("commitment_payment_ref", "TEXT"),
        ("completion_payment_ref", "TEXT"),
        ("completion_fee_rate", "REAL"),
        # The web app's case id. Tagged onto every letter sent through
        # Resend so its webhook can match a delivery, bounce or open back
        # to the case without the engine calling into the web app.
        ("external_ref", "TEXT"),
        # The open-tracking pixel for this case, signed and handed over by
        # the web app at start. The engine never mints it: the signing key
        # stays on the web app, so the worst a compromised engine can do is
        # drop the pixel, not forge opens for another case. Stored because
        # every letter over the life of the negotiation carries it, not just
        # the first one.
        ("open_pixel_url", "TEXT"),
        # The figure autopilot was about to accept when AUTOPILOT_HOLD_FOR_REVIEW
        # stopped it. Before these columns existed the hold wrote
        # status=HELD_FOR_REVIEW and nothing else, so the amount the hospital
        # had agreed to was lost -- the settlement could not be completed
        # afterwards even by hand, because nothing recorded what it was for.
        ("pending_settlement_amount", "REAL"),
        ("held_for_review_at", "TEXT"),
        ("held_for_review_reason", "TEXT"),
        # The round cap. Reaching it used to be silent: the policy
        # returned ESCALATE_SUPERVISORY, the analysis recorded a figure
        # nobody would send, and the negotiation simply stopped moving
        # with nothing saying why. Written once, so the notice fires once
        # rather than on every subsequent reply.
        ("escalated_at", "TEXT"),
        ("escalated_reason", "TEXT"),
        # Chasing a provider who replied and then went quiet. Its own
        # counter and its own clock, because cadence_step is spent on the
        # "we have not heard from you" schedule and caps at two -- a case
        # that reached a reply has usually spent both, so sharing the
        # counter would mean a promise could never be chased at all.
        ("promise_chase_step", "INTEGER DEFAULT 0"),
        ("promise_chase_last_at", "TEXT"),
        # Written when the chases are spent. The status is deliberately
        # NOT changed at that point (see promise_chase_exhausted in
        # engine/negotiator.py), so this is the only record that the
        # automatic process has finished with the case and a person needs
        # to decide.
        ("promise_chase_exhausted_at", "TEXT"),
        ("promise_chase_exhausted_reason", "TEXT"),
        # The answer we send a provider who tells us to wait. Reported
        # 2026-12-22: a hospital wrote that the corrected bill was on its
        # way and heard nothing back from us at all -- #87 had correctly
        # stopped the case from moving, and stopping was all it did, so
        # the thread went silent for the whole fourteen days until the
        # chase. The status is stored beside the timestamp because that
        # is what makes the acknowledgement fire once per promise instead
        # of once per message: a provider who writes "still working on
        # it" three times, or an out-of-office that answers our own
        # acknowledgement, must not start a correspondence loop.
        ("promise_ack_at", "TEXT"),
        ("promise_ack_status", "TEXT"),
        # Whether hipaa_authorization_text is a document the patient
        # signed, or the engine's own unexecuted template. Everything
        # that encloses an authorisation turns on this, and it cannot be
        # recovered from the text -- the template used to read as though
        # it had been signed, which is why nothing ever enclosed it.
        ("hipaa_authorization_signed", "INTEGER DEFAULT 0"),
        # When we thanked the provider for the corrected statement.
        # Reported 2026-12-23: "the acknowledgement letters are not sent
        # after the new bill is received from the provider". Stored so
        # the thanks is sent once -- a provider who sends the statement
        # twice, or whose first message is redelivered, must not start a
        # correspondence loop.
        ("revised_bill_acknowledged_at", "TEXT"),
        # When we answered a provider who asked the patient for written
        # authorisation. Once per case, because the answer is "we are
        # obtaining it" and repeating that sentence adds nothing -- if
        # they ask twice it is because we never delivered, which is a
        # person's problem and not another letter's. See
        # answer_authorisation_request in engine/negotiator.py.
        ("auth_request_answered_at", "TEXT"),
    ]
    for col_name, col_def in migration_cols_negotiations:
        _add_column(cursor, "negotiations", col_name, col_def)

    migration_cols_messages = [
        ("message_id_header", "TEXT"),
        ("in_reply_to_header", "TEXT"),
        ("references_header", "TEXT")
    ]
    for col_name, col_def in migration_cols_messages:
        _add_column(cursor, "negotiation_messages", col_name, col_def)
    # What the provider actually attached to this message.
    #
    # Until 2026-12-23 an attachment was read for the revised-bill check
    # and then thrown away. Everything else a billing office sent --
    # itemised statements above all, which are the whole point of asking
    # for one -- was gone the moment it was classified. The case screen
    # said "The provider sent a full line-by-line bill. We're auditing
    # it" above nothing at all, because nothing had been kept.
    #
    # A JSON list of {filename, media_type, size, content_b64}, on the
    # message rather than the negotiation, because a case collects
    # several of these over its life and each belongs to the reply it
    # came on.
    _add_column(cursor, "negotiation_messages", "attachments_json", "TEXT")

    # Whether those files are withheld until the completion fee is paid.
    #
    # Set on a bill whose reduction we could not work out by ourselves.
    # Such a bill used to be left free to open, so a customer could read
    # the corrected bill without paying for it whenever our reading of it
    # failed (reported 2026-12-29).
    #
    # Three states, and the null matters: null is a message recorded
    # before this column existed, 1 is withheld, 0 is a decision that the
    # file is free. The update below only ever touches nulls, so a bill a
    # person has released stays released across restarts.
    _add_column(cursor, "negotiation_messages", "attachments_locked", "INTEGER")
    cursor.execute(
        "UPDATE negotiation_messages SET attachments_locked = 1 "
        "WHERE attachments_locked IS NULL AND direction = ? AND attachments_json LIKE ? "
        "AND analysis_json LIKE ? AND analysis_json NOT LIKE ? AND analysis_json NOT LIKE ?",
        (
            "INBOUND",
            "%content_b64%",
            '%"category": "ITEMIZED_BILL_PROVIDED"%',
            '%"reason": "no_reduction"%',
            '%"reason": "higher"%',
        ),
    )

    # Resolving a dead reply.
    #
    # Without these the count in /api/health can only ever go up. Two QA
    # replies from 18 November reached 3,937 and 3,870 sightings by 18
    # December -- the negotiations behind them had been deleted with a
    # test account, so they could never match, and nothing in the product
    # could say so. A health field that never returns to zero stops being
    # read, which is the failure this table was built to prevent one level
    # down.
    migration_cols_unmatched = [
        ("resolved_at", "TEXT"),
        ("resolved_reason", "TEXT"),
    ]
    for col_name, col_def in migration_cols_unmatched:
        _add_column(cursor, "unmatched_replies", col_name, col_def)

    # get_negotiation reads the whole timeline for one negotiation on every
    # single call -- WHERE negotiation_id = ? ORDER BY created_at ASC. Postgres
    # does not index a foreign key column for you, and SQLite does not either,
    # so without this both sequentially scan every message ever stored. The
    # column order matches the query: equality first, then the sort.
    cursor.execute(
        "CREATE INDEX IF NOT EXISTS negotiation_messages_negotiation_id_created_at_idx "
        "ON negotiation_messages (negotiation_id, created_at)"
    )

    if POSTGRES:
        # Defence in depth. The engine connects as the table owner, which is
        # not subject to RLS, so this changes nothing about how it works. What
        # it does is make the tables empty to anon and authenticated if this
        # schema is ever added to the Data API's exposed list -- deliberately
        # or by someone who did not know these were in here. No policies, for
        # the same reason bill_extractions has none: nothing should reach this
        # data except the service.
        for table in ("negotiations", "negotiation_messages", "unmatched_replies"):
            cursor.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")

    conn.commit()
    conn.close()

# Initialize DB on module import
init_db()

class NegotiationRepository:
    @staticmethod
    def update_fields(negotiation_id: str, **fields):
        """Sets the given negotiation columns. Keys are internal column names, never user input."""
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        assignments = ", ".join(f"{name} = ?" for name in fields)
        cursor.execute(
            f"UPDATE negotiations SET {assignments}, updated_at = ? WHERE id = ? OR tracking_code = ?",
            (*fields.values(), now, negotiation_id, negotiation_id)
        )
        conn.commit()
        conn.close()

    @staticmethod
    def get_revised_bill_pdf_path(negotiation_id: str) -> Optional[str]:
        """Reads the stored PDF path directly, bypassing the paywall check in get_negotiation."""
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("SELECT revised_bill_pdf_path FROM negotiations WHERE id = ? OR tracking_code = ?", (negotiation_id, negotiation_id))
        row = cursor.fetchone()
        conn.close()
        return row["revised_bill_pdf_path"] if row else None

    @staticmethod
    def get_revised_bill_pdf_bytes(negotiation_id: str) -> Optional[bytes]:
        """The stored PDF itself, or None when this negotiation has no usable copy.

        Falls back to the on-disk file for negotiations whose bill arrived
        before the bytes were stored in the row, and for those the file may
        well be gone -- which is the whole reason the column exists.
        """
        found = NegotiationRepository.get_revised_bill_file(negotiation_id)
        return found["content"] if found else None

    @staticmethod
    def get_revised_bill_file(negotiation_id: str, only_if_paid: bool = False) -> Optional[Dict[str, Any]]:
        """The bill's file, its type and whether it is paid for, in one read.

        One query on purpose. Every connection to the database takes most of
        a second, and opening a bill used to make three, the first of which
        loaded the whole negotiation to look at a single flag.

        None when there is no such negotiation. `content` is None when no
        usable file is held, and always when `only_if_paid` is set and the
        completion fee is not paid.
        """
        conn = get_connection()
        try:
            cursor = conn.cursor()
            cursor.execute(
                "SELECT completion_paid, completion_fee, revised_bill_media_type, revised_bill_pdf_path, "
                "CASE WHEN ? = 0 OR COALESCE(completion_paid, 0) <> 0 THEN revised_bill_pdf_b64 END AS encoded "
                "FROM negotiations WHERE id = ? OR UPPER(tracking_code) = UPPER(?)",
                (1 if only_if_paid else 0, negotiation_id, negotiation_id),
            )
            row = cursor.fetchone()
        finally:
            conn.close()
        if not row:
            return None

        found = {
            "completion_paid": bool(row["completion_paid"]),
            "completion_fee": row["completion_fee"],
            "media_type": row["revised_bill_media_type"] or "application/pdf",
            "content": None,
        }
        if only_if_paid and not found["completion_paid"]:
            return found
        if row["encoded"]:
            try:
                found["content"] = base64.b64decode(row["encoded"])
                return found
            except Exception as exc:
                print(f"[REVISED-BILL] {negotiation_id}: stored PDF will not decode ({exc})", flush=True)
        path = row["revised_bill_pdf_path"]
        if path and os.path.exists(path):
            with open(path, "rb") as f:
                found["content"] = f.read()
        return found

    @staticmethod
    def attachments_withheld(locked: Any, completion_paid: Any, status: Optional[str]) -> bool:
        """Is this message's file being held for the completion fee?

        A closed negotiation has no fee left to pay, so nothing on it is
        held: a lock nobody can ever open is not a paywall.
        """
        return bool(locked) and not completion_paid and not str(status or "").startswith("CLOSED")

    @staticmethod
    def get_held_bill(negotiation_id: str) -> Optional[Dict[str, Any]]:
        """The newest withheld bill on this negotiation, files and all, or None."""
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            "SELECT id, content_markdown, attachments_json, analysis_json FROM negotiation_messages "
            "WHERE negotiation_id = ? AND attachments_locked = 1 AND attachments_json IS NOT NULL "
            "ORDER BY created_at DESC",
            (negotiation_id,),
        )
        row = cursor.fetchone()
        conn.close()
        if not row:
            return None
        return {
            "message_id": row["id"],
            "repeat": bool(json.loads(row["analysis_json"] or "{}").get("repeat_bill")),
            "body": row["content_markdown"] or "",
            "documents": [
                {
                    "filename": a.get("filename") or "attachment",
                    "media_type": a.get("media_type") or "application/octet-stream",
                    "content": base64.b64decode(a.get("content_b64") or ""),
                }
                for a in json.loads(row["attachments_json"] or "[]")
            ],
        }

    @staticmethod
    def release_held_bills(negotiation_id: str) -> None:
        """Makes every withheld file on this negotiation free to open."""
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            "UPDATE negotiation_messages SET attachments_locked = 0 "
            "WHERE negotiation_id = ? AND attachments_locked = 1",
            (negotiation_id,),
        )
        conn.commit()
        conn.close()

    @staticmethod
    def mark_repeat_bill(message_id: str, repeat: bool = True) -> None:
        """Records that a reply's bill is the old one again, or takes that back.

        The files stay, locked: staff can check them, and the customer is
        told rather than handed the bill they already have.
        """
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("SELECT analysis_json FROM negotiation_messages WHERE id = ?", (message_id,))
        row = cursor.fetchone()
        if row:
            analysis = json.loads(row["analysis_json"] or "{}")
            analysis["repeat_bill"] = repeat
            cursor.execute(
                "UPDATE negotiation_messages SET analysis_json = ?, attachments_locked = 1 WHERE id = ?",
                (json.dumps(analysis), message_id),
            )
        conn.commit()
        conn.close()

    @staticmethod
    def move_bill_off_message(message_id: str, placeholder: str) -> None:
        """Removes a bill from its message once the negotiation holds it."""
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            "UPDATE negotiation_messages SET attachments_json = NULL, attachments_locked = 0, "
            "content_markdown = ? WHERE id = ?",
            (placeholder, message_id),
        )
        conn.commit()
        conn.close()

    @staticmethod
    def backfill_message_attachments(
        message_id: str, attachments: List[Dict[str, Any]], locked: bool = False
    ) -> int:
        """Attach files to a reply that was recorded before they were kept.

        The poller re-reads the latest messages in the mailbox on every
        run and skips any it has already recorded, so a reply ingested
        before attachments were stored (before 2026-12-23T20:32Z) would
        keep its empty list forever while the files sat in the inbox
        being re-read and discarded on every poll. Five JPEG photos of a
        five-page itemised bill did exactly that, logged as refused
        fifteen times over.

        Only ever fills a blank. It will not replace a stored list, so a
        re-poll cannot duplicate or reorder files -- the positions are
        how they are fetched, and the web app holds links built from
        them.

        It is the CALLER's job not to offer the corrected bill here: that
        document is what the completion fee buys, and attaching it to its
        own message would publish it through a route with no fee check.
        The poller tests the placeholder body for exactly that. This
        method cannot see which message is which, so the guard lives
        where the answer is known, and both ends carry a test.

        Returns how many files were attached, so a caller can log it.
        """
        if not attachments:
            return 0
        payload = [
            {
                "filename": a.get("filename") or "attachment",
                "media_type": a.get("media_type") or "application/octet-stream",
                "size": len(a.get("content") or b""),
                "content_b64": base64.b64encode(a.get("content") or b"").decode("ascii"),
            }
            for a in attachments
            if a.get("content")
        ]
        if not payload:
            return 0

        conn = get_connection()
        cursor = conn.cursor()
        # The emptiness test is in the WHERE clause rather than in a read
        # followed by a write: two pollers can overlap, and a check-then-
        # set would let the second one overwrite the first one's files
        # between the two statements.
        cursor.execute(
            "UPDATE negotiation_messages SET attachments_json = ?, attachments_locked = ? "
            "WHERE id = ? AND (attachments_json IS NULL OR attachments_json = '' OR attachments_json = '[]')",
            (json.dumps(payload), 1 if locked else 0, message_id),
        )
        changed = cursor.rowcount
        conn.commit()
        conn.close()
        return len(payload) if changed else 0

    @staticmethod
    def get_message_attachment(
        negotiation_id: str, message_id: str, index: int
    ) -> Optional[Dict[str, Any]]:
        """One attachment off one message, bytes and all, or None.

        Scoped by negotiation as well as message id: the caller supplies
        both, and a message id that belongs to a different negotiation
        must not resolve. The web app checks that the signed-in user owns
        the case, and that check is worth nothing if the id it checked
        can be swapped for another case's message.
        """
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            "SELECT m.attachments_json, m.attachments_locked, n.completion_paid, n.status "
            "FROM negotiation_messages m "
            "JOIN negotiations n ON n.id = m.negotiation_id "
            "WHERE m.id = ? AND (n.id = ? OR n.tracking_code = ?)",
            (message_id, negotiation_id, negotiation_id),
        )
        row = cursor.fetchone()
        conn.close()
        if not row or not row["attachments_json"]:
            return None
        stored = json.loads(row["attachments_json"])
        if index < 0 or index >= len(stored):
            return None
        found = stored[index]
        return {
            "filename": found.get("filename") or "attachment",
            "media_type": found.get("media_type") or "application/octet-stream",
            "content": base64.b64decode(found.get("content_b64") or ""),
            "withheld": NegotiationRepository.attachments_withheld(
                row["attachments_locked"], row["completion_paid"], row["status"]
            ),
        }

    @staticmethod
    def get_revised_bill_media_type(negotiation_id: str) -> str:
        """The stored bill's content type, defaulting to PDF.

        Every row written before the poller accepted images holds null
        here, and for those a PDF is exactly what it is.
        """
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            "SELECT revised_bill_media_type FROM negotiations WHERE id = ? OR tracking_code = ?",
            (negotiation_id, negotiation_id),
        )
        row = cursor.fetchone()
        conn.close()
        stored = row["revised_bill_media_type"] if row else None
        return stored or "application/pdf"

    @staticmethod
    def get_revised_bill(negotiation_id: str) -> Optional[str]:
        """Reads the revised bill directly, bypassing the paywall check in get_negotiation."""
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("SELECT revised_bill_markdown FROM negotiations WHERE id = ? OR tracking_code = ?", (negotiation_id, negotiation_id))
        row = cursor.fetchone()
        conn.close()
        return row["revised_bill_markdown"] if row else None

    @staticmethod
    def create_negotiation(
        provider_name: str,
        patient_name: str,
        account_number: str,
        total_billed: float,
        patient_due: float,
        initial_offer: float,
        audit_result: Dict[str, Any],
        initial_letter: str,
        hipaa_auth_text: str,
        hospital_email: str = "",
        patient_email: str = "",
        auto_pilot_enabled: bool = True,
        external_ref: str = "",
        open_pixel_url: str = ""
    ) -> Dict[str, Any]:
        neg_id = str(uuid.uuid4())
        short_id = neg_id[:6].upper()
        # Clean tracking code: e.g. BFX-85273-A1B2
        #
        # .upper() is load-bearing, not tidiness. The account-number segment
        # is taken verbatim from the bill, so it can carry letters in any
        # case -- "acct-t4417" becomes "t4417". The reply path uppercases
        # whatever it finds (inbound_poller._extract_tracking_code), and the
        # lookup used to compare exactly, so a letter sent under a code with
        # a lowercase letter in it could never be matched to its own reply.
        # The provider answers, the engine parses the code, finds nothing,
        # and drops it -- permanently, because the case id lives on the row
        # it could not find.
        clean_acc = "".join(c for c in account_number if c.isalnum())[-5:].upper() or "BILL"
        tracking_code = f"BFX-{clean_acc}-{short_id}"
        now = datetime.now(timezone.utc).isoformat()
        
        # Root RFC 5322 Message-ID
        root_msg_id = f"<{tracking_code}-0@billfixr.com>"

        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute("""
        INSERT INTO negotiations (
            id, tracking_code, provider_name, patient_name, account_number,
            total_billed, original_balance_due, current_demanded_balance,
            current_offer, status, hospital_email, patient_email,
            audit_summary_json, hipaa_authorization_text, created_at, updated_at,
            root_message_id, last_message_id, auto_pilot_enabled, external_ref,
            open_pixel_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            neg_id, tracking_code, provider_name, patient_name, account_number,
            total_billed, patient_due, patient_due,
            initial_offer, "DISPATCHED", hospital_email, patient_email,
            json.dumps(audit_result), hipaa_auth_text, now, now,
            root_msg_id, root_msg_id, 1 if auto_pilot_enabled else 0, external_ref or None,
            open_pixel_url or None
        ))

        # Add initial outbound dispute letter message
        msg_id = str(uuid.uuid4())
        cursor.execute("""
        INSERT INTO negotiation_messages (
            id, negotiation_id, direction, sender, recipient, subject,
            content_markdown, analysis_json, proposed_action_json, status, created_at,
            message_id_header, in_reply_to_header, references_header
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            msg_id, neg_id, "OUTBOUND", patient_name, provider_name,
            f"Formal Billing Dispute & Settlement Offer [{tracking_code}]",
            initial_letter,
            json.dumps({"type": "INITIAL_DISPUTE", "offer_amount": initial_offer}),
            json.dumps({"recommendation": "Awaiting response from hospital billing department (allow 14-30 days)."}),
            "SENT", now,
            root_msg_id, None, root_msg_id
        ))

        conn.commit()
        conn.close()

        return NegotiationRepository.get_negotiation(neg_id)

    @staticmethod
    def get_negotiation(negotiation_id: str) -> Optional[Dict[str, Any]]:
        conn = get_connection()
        cursor = conn.cursor()

        # The tracking code is compared case-insensitively. The generator
        # now uppercases it, but rows written before that fix keep whatever
        # case the account number had, and the reply path uppercases every
        # code it extracts -- so an exact comparison would leave those rows
        # permanently unreachable by their own replies. UPPER() on both
        # sides costs a scan of a small table and buys back every one of
        # them. Works identically on SQLite and Postgres.
        cursor.execute(
            "SELECT * FROM negotiations WHERE id = ? OR UPPER(tracking_code) = UPPER(?)",
            (negotiation_id, negotiation_id),
        )
        row = cursor.fetchone()
        if not row:
            conn.close()
            return None

        neg = dict(row)
        # Rows from before the rate was recorded are quoted at the default,
        # so say so: the web app charges the rate it reads here.
        if neg.get("completion_fee_rate") is None:
            neg["completion_fee_rate"] = COMPLETION_FEE_RATE
        if neg.get("audit_summary_json"):
            neg["audit_summary"] = json.loads(neg["audit_summary_json"])
        if neg.get("payment_instructions_json"):
            neg["payment_instructions"] = json.loads(neg["payment_instructions_json"])
        else:
            neg["payment_instructions"] = None

        cursor.execute("SELECT * FROM negotiation_messages WHERE negotiation_id = ? ORDER BY created_at ASC", (neg["id"],))
        messages = []
        for msg_row in cursor.fetchall():
            m = dict(msg_row)
            if m.get("analysis_json"):
                m["analysis"] = json.loads(m["analysis_json"])
            if m.get("proposed_action_json"):
                m["proposed_action"] = json.loads(m["proposed_action_json"])
            # The files themselves never ride along on a negotiation
            # response -- a scanned statement is megabytes of base64 and
            # this dict is the body of every read. Only what is needed to
            # list and link them; the bytes have their own endpoint.
            stored_attachments = json.loads(m.pop("attachments_json", None) or "[]")
            m["attachments"] = [
                {"index": i, "filename": a.get("filename"), "media_type": a.get("media_type"), "size": a.get("size")}
                for i, a in enumerate(stored_attachments)
            ]
            m["attachments_locked"] = bool(stored_attachments) and NegotiationRepository.attachments_withheld(
                m.get("attachments_locked"), neg.get("completion_paid"), neg.get("status")
            )
            messages.append(m)

        neg["messages"] = messages
        conn.close()

        # The revised bill is only released once the completion fee is paid.
        neg["completion_paid"] = bool(neg.get("completion_paid"))
        neg["commitment_paid"] = bool(neg.get("commitment_paid"))
        neg["revised_bill_has_pdf"] = bool(
            neg.get("revised_bill_pdf_b64") or neg.get("revised_bill_pdf_path")
        )
        neg["revised_bill_available"] = bool(neg.get("revised_bill_markdown")) or neg["revised_bill_has_pdf"]
        # The file path never leaves the server, and the text is hidden until the fee is paid.
        neg.pop("revised_bill_pdf_path", None)
        # Nor do the bytes: this dict is the body of every negotiation
        # response, and a scanned hospital bill would be megabytes of
        # base64 on each one. The PDF has its own endpoint.
        neg.pop("revised_bill_pdf_b64", None)
        if not neg["completion_paid"]:
            neg["revised_bill_markdown"] = None
        if neg.get("revised_bill_check_json"):
            neg["revised_bill_check"] = json.loads(neg["revised_bill_check_json"])
        return neg

    @staticmethod
    def find_id_by_external_ref(external_ref: str) -> Optional[str]:
        """The negotiation already opened for this caller-supplied reference, if any.

        The web app passes its case id here. It lets a repeated start (a
        timed-out request, a retry after a lost link) find the negotiation
        that exists instead of creating a second one and writing to the
        hospital again.
        """
        if not external_ref:
            return None
        conn = get_connection()
        try:
            cursor = conn.cursor()
            cursor.execute(
                "SELECT id FROM negotiations WHERE external_ref = ? ORDER BY created_at ASC LIMIT 1",
                (external_ref,),
            )
            row = cursor.fetchone()
            return dict(row)["id"] if row else None
        finally:
            conn.close()

    @staticmethod
    def find_id_by_message_id(message_ids: List[str]) -> Optional[str]:
        """Resolves a negotiation by RFC 5322 Message-ID tokens (In-Reply-To / References)
        when a provider replies without preserving the BFX tracking code in the subject/body."""
        cleaned = [m.strip() for m in message_ids if m and m.strip()]
        if not cleaned:
            return None
        conn = get_connection()
        try:
            cursor = conn.cursor()
            for mid in cleaned:
                cursor.execute(
                    "SELECT id FROM negotiations WHERE root_message_id = ? OR last_message_id = ? LIMIT 1",
                    (mid, mid),
                )
                row = cursor.fetchone()
                if row:
                    return dict(row)["id"]
                cursor.execute(
                    "SELECT negotiation_id FROM negotiation_messages WHERE message_id_header = ? LIMIT 1",
                    (mid,),
                )
                row = cursor.fetchone()
                if row:
                    return dict(row)["negotiation_id"]
            return None
        finally:
            conn.close()

    @staticmethod
    def list_negotiations() -> List[Dict[str, Any]]:
        conn = get_connection()
        cursor = conn.cursor()
        # external_ref is the web app's case id. It is in this projection
        # so the app can ask "does this case already have a negotiation?"
        # before starting another one. Without it the only answer was the
        # app's own cases.negotiation_id -- which is written AFTER the
        # engine returns, so a start that timed out left a real
        # negotiation, with a letter already sent, that the app could not
        # see and would happily duplicate.
        cursor.execute("SELECT id, tracking_code, provider_name, patient_name, account_number, total_billed, current_demanded_balance, current_offer, status, auto_pilot_enabled, external_ref, updated_at FROM negotiations ORDER BY updated_at DESC")
        items = [dict(r) for r in cursor.fetchall()]
        conn.close()
        return items

    @staticmethod
    def add_message(
        negotiation_id: str,
        direction: str,
        sender: str,
        recipient: str,
        subject: str,
        content_markdown: str,
        analysis: Optional[Dict[str, Any]] = None,
        proposed_action: Optional[Dict[str, Any]] = None,
        status: str = "RECEIVED",
        message_id_header: Optional[str] = None,
        in_reply_to_header: Optional[str] = None,
        references_header: Optional[str] = None,
        attachments: Optional[List[Dict[str, Any]]] = None,
        attachments_locked: bool = False,
    ) -> Dict[str, Any]:
        conn = get_connection()
        cursor = conn.cursor()
        msg_id = str(uuid.uuid4())
        now = datetime.now(timezone.utc).isoformat()

        # Stored with the bytes, so the file survives a container that
        # keeps no filesystem -- the same reason the revised bill's bytes
        # live on its row (#114).
        attachments_json = None
        if attachments:
            attachments_json = json.dumps([
                {
                    "filename": a.get("filename") or "attachment",
                    "media_type": a.get("media_type") or "application/octet-stream",
                    "size": len(a.get("content") or b""),
                    "content_b64": base64.b64encode(a.get("content") or b"").decode("ascii"),
                }
                for a in attachments
                if a.get("content")
            ]) or None

        cursor.execute("""
        INSERT INTO negotiation_messages (
            id, negotiation_id, direction, sender, recipient, subject,
            content_markdown, analysis_json, proposed_action_json, status, created_at,
            message_id_header, in_reply_to_header, references_header, attachments_json,
            attachments_locked
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            msg_id, negotiation_id, direction, sender, recipient, subject,
            content_markdown,
            json.dumps(analysis) if analysis else None,
            json.dumps(proposed_action) if proposed_action else None,
            status, now,
            message_id_header, in_reply_to_header, references_header,
            attachments_json,
            1 if attachments_locked else 0,
        ))

        # Update last_message_id on negotiation if provided
        if message_id_header:
            cursor.execute("UPDATE negotiations SET last_message_id = ? WHERE id = ?", (message_id_header, negotiation_id))

        # Update negotiation status if provided in analysis
        if analysis and "new_status" in analysis:
            new_status = analysis["new_status"]
            new_balance = analysis.get("revised_balance")
            if new_balance is not None:
                cursor.execute("UPDATE negotiations SET status = ?, current_demanded_balance = ?, updated_at = ? WHERE id = ?", (new_status, new_balance, now, negotiation_id))
            else:
                cursor.execute("UPDATE negotiations SET status = ?, updated_at = ? WHERE id = ?", (new_status, now, negotiation_id))
        else:
            cursor.execute("UPDATE negotiations SET updated_at = ? WHERE id = ?", (now, negotiation_id))

        conn.commit()
        conn.close()

        return {"id": msg_id, "created_at": now}

    @staticmethod
    def set_support_email(negotiation_id: str, support_email: str):
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute(
            "UPDATE negotiations SET support_email = ?, updated_at = ? WHERE id = ?",
            (support_email, now, negotiation_id),
        )
        conn.commit()
        conn.close()

    @staticmethod
    def reconcile_root_message_id(
        negotiation_id: str,
        real_message_id: str,
        previous_message_id: Optional[str],
    ):
        """Rewrites the thread root to the Message-ID the mail provider actually used.

        Resend assigns its own Message-ID and ignores the one this engine
        generated, so without this the negotiation is rooted on an id that
        exists nowhere, every reply quotes an id with no match, and
        inbound_poller silently fails to thread any of them. The message row
        is rewritten in the same transaction as the negotiation: a half-done
        reconcile would leave the two disagreeing about the same thread.
        """
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute(
            "UPDATE negotiations SET root_message_id = ?, last_message_id = ?, updated_at = ? WHERE id = ?",
            (real_message_id, real_message_id, now, negotiation_id),
        )
        cursor.execute(
            "UPDATE negotiation_messages SET message_id_header = ?, references_header = ? "
            "WHERE negotiation_id = ? AND message_id_header = ?",
            (real_message_id, real_message_id, negotiation_id, previous_message_id),
        )
        conn.commit()
        conn.close()

    # Fields an admin may correct through the edit-field endpoint. The
    # column name cannot be parameterised, so it is interpolated -- which
    # makes the allowlist the only thing standing between a caller and
    # arbitrary SQL in that statement.
    #
    # Money, status, payment and paywall columns are deliberately absent.
    # Each has its own endpoint that records why it changed and keeps the
    # fee arithmetic consistent; free-text editing of settled_amount or
    # completion_paid would walk straight past all of it.
    EDITABLE_FIELDS = frozenset({
        "provider_name",
        "patient_name",
        "account_number",
        "hospital_email",
        "patient_email",
        "support_email",
        "admin_notes",
    })

    @staticmethod
    def set_editable_field(negotiation_id: str, field: str, value: Any):
        if field not in NegotiationRepository.EDITABLE_FIELDS:
            allowed = ", ".join(sorted(NegotiationRepository.EDITABLE_FIELDS))
            raise ValueError(f"'{field}' is not an editable field. Editable fields are: {allowed}.")
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute(
            f"UPDATE negotiations SET {field} = ?, updated_at = ? WHERE id = ? OR tracking_code = ?",
            (value, now, negotiation_id, negotiation_id),
        )
        conn.commit()
        conn.close()

    @staticmethod
    def update_negotiation_offer(negotiation_id: str, new_offer: float, new_status: str = "COUNTER_OFFER_SENT"):
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute("UPDATE negotiations SET current_offer = ?, status = ?, updated_at = ? WHERE id = ?", (new_offer, new_status, now, negotiation_id))
        conn.commit()
        conn.close()

    @staticmethod
    def update_threading(negotiation_id: str, last_message_id: str, root_message_id: Optional[str] = None):
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        if root_message_id:
            cursor.execute("UPDATE negotiations SET last_message_id = ?, root_message_id = ?, updated_at = ? WHERE id = ?", (last_message_id, root_message_id, now, negotiation_id))
        else:
            cursor.execute("UPDATE negotiations SET last_message_id = ?, updated_at = ? WHERE id = ?", (last_message_id, now, negotiation_id))
        conn.commit()
        conn.close()

    @staticmethod
    def set_payment_instructions(negotiation_id: str, instructions: Dict[str, Any]):
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute("UPDATE negotiations SET payment_instructions_json = ?, status = 'SETTLED', updated_at = ? WHERE id = ?", (json.dumps(instructions), now, negotiation_id))
        conn.commit()
        conn.close()

    @staticmethod
    def toggle_auto_pilot(negotiation_id: str, enabled: bool):
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute("UPDATE negotiations SET auto_pilot_enabled = ?, updated_at = ? WHERE id = ?", (1 if enabled else 0, now, negotiation_id))
        conn.commit()
        conn.close()

    @staticmethod
    def record_edit(negotiation_id: str, field: str, old_val: Any, new_val: Any, reason: str, actor: str = "User") -> Dict[str, Any]:
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute("SELECT edit_history_json FROM negotiations WHERE id = ? OR tracking_code = ?", (negotiation_id, negotiation_id))
        row = cursor.fetchone()
        history = json.loads(row["edit_history_json"]) if row and row["edit_history_json"] else []
        entry = {
            "actor": actor,
            "field": field,
            "old_val": old_val,
            "new_val": new_val,
            "reason": reason,
            "timestamp": now,
        }
        history.append(entry)
        cursor.execute("UPDATE negotiations SET edit_history_json = ?, updated_at = ? WHERE id = ? OR tracking_code = ?", (json.dumps(history), now, negotiation_id, negotiation_id))
        conn.commit()
        conn.close()
        return entry

    @staticmethod
    def record_rescan(negotiation_id: str, what_changed: str, additional_savings: float, explanation: str) -> Dict[str, Any]:
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute("SELECT rescan_count, rescan_history_json FROM negotiations WHERE id = ? OR tracking_code = ?", (negotiation_id, negotiation_id))
        row = cursor.fetchone()
        count = (row["rescan_count"] or 0) if row else 0
        if count >= 1:
            conn.close()
            raise ValueError("1-time user rescan limit has already been reached for this case.")
        
        history = json.loads(row["rescan_history_json"]) if row and row["rescan_history_json"] else []
        entry = {
            "timestamp": now,
            "what_changed": what_changed,
            "additional_savings": additional_savings,
            "explanation": explanation,
            "iteration": count + 1,
        }
        history.append(entry)
        cursor.execute("UPDATE negotiations SET rescan_count = ?, rescan_history_json = ?, updated_at = ? WHERE id = ? OR tracking_code = ?", (count + 1, json.dumps(history), now, negotiation_id, negotiation_id))
        conn.commit()
        conn.close()
        return entry

    @staticmethod
    def record_admin_rerun(negotiation_id: str, instructions: str, scope: str, result: Dict[str, Any]) -> Dict[str, Any]:
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute("SELECT admin_rerun_count, admin_rerun_history_json FROM negotiations WHERE id = ? OR tracking_code = ?", (negotiation_id, negotiation_id))
        row = cursor.fetchone()
        count = (row["admin_rerun_count"] or 0) if row else 0
        history = json.loads(row["admin_rerun_history_json"]) if row and row["admin_rerun_history_json"] else []
        entry = {
            "version": count + 2,
            "instructions": instructions,
            "scope": scope,
            "timestamp": now,
            "result_summary": result.get("summary", ""),
            "proposed_offer": result.get("proposed_offer"),
            "savings": result.get("savings"),
        }
        history.append(entry)
        cursor.execute("UPDATE negotiations SET admin_rerun_count = ?, admin_rerun_history_json = ?, updated_at = ? WHERE id = ? OR tracking_code = ?", (count + 1, json.dumps(history), now, negotiation_id, negotiation_id))
        conn.commit()
        conn.close()
        return entry

    @staticmethod
    def update_cadence(negotiation_id: str, step: int, status: str, draft: Optional[str] = None):
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        if draft:
            cursor.execute("UPDATE negotiations SET cadence_step = ?, cadence_status = ?, no_response_notice_draft = ?, updated_at = ? WHERE id = ? OR tracking_code = ?", (step, status, draft, now, negotiation_id, negotiation_id))
        else:
            cursor.execute("UPDATE negotiations SET cadence_step = ?, cadence_status = ?, updated_at = ? WHERE id = ? OR tracking_code = ?", (step, status, now, negotiation_id, negotiation_id))
        conn.commit()
        conn.close()

    @staticmethod
    def close_case(negotiation_id: str, reason: str, approved_by_admin: bool = True, guidance: Optional[str] = None, status: str = "CLOSED_NO_RESPONSE"):
        """Ends a negotiation.

        `status` defaults to CLOSED_NO_RESPONSE, which is what every caller
        wanted while silence was the only ending the product had. A case
        the provider answered and then refused needs a different one --
        CLOSED_PROVIDER_DISPUTED -- because the customer is told a
        different story and the two must be distinguishable afterwards.
        Writing both as CLOSED_NO_RESPONSE would mean telling someone
        their provider never replied while the reply sits in their own
        case file.
        """
        if status not in ("CLOSED_NO_RESPONSE", "CLOSED_PROVIDER_DISPUTED"):
            raise ValueError(f"{status} is not an ending this closes a case with.")
        conn = get_connection()
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute("UPDATE negotiations SET status = ?, closed_reason = ?, closure_approved_by_admin = ?, updated_at = ? WHERE id = ? OR tracking_code = ?", (status, reason, 1 if approved_by_admin else 0, now, negotiation_id, negotiation_id))
        conn.commit()
        conn.close()


    # ---- Replies that match no negotiation -------------------------------

    @staticmethod
    def record_unmatched_reply(
        tracking_code: str,
        sender: str,
        subject: str = "",
        message_id: str = "",
    ) -> bool:
        """Records a reply whose tracking code has no negotiation.

        Returns True the first time a given message is seen and False
        afterwards, so the caller can log loudly once instead of on every
        poll. The poller re-reads the latest fifteen messages every run and
        marks nothing as seen, so without this the same dead reply reports
        itself forever -- which, at a 30-minute cadence, is 48 identical
        errors a day and a fast way to teach everyone to ignore the log.

        Keyed on the RFC 5322 Message-ID where there is one. Some senders
        omit it, so the fallback is the code and the sender together: that
        can merge two genuinely different replies from the same provider on
        the same dead code, which is the right way round -- the alternative
        is a new row, and a fresh error, on every poll.
        """
        key = (message_id or "").strip() or f"{tracking_code}|{sender}"
        now = datetime.now(timezone.utc).isoformat()
        conn = get_connection()
        cursor = conn.cursor()
        try:
            cursor.execute("SELECT times_seen FROM unmatched_replies WHERE message_key = ?", (key,))
            existing = cursor.fetchone()
            if existing:
                cursor.execute(
                    "UPDATE unmatched_replies SET last_seen_at = ?, times_seen = ? WHERE message_key = ?",
                    (now, dict(existing)["times_seen"] + 1, key),
                )
                conn.commit()
                return False

            cursor.execute(
                "INSERT INTO unmatched_replies "
                "(message_key, tracking_code, sender, subject, first_seen_at, last_seen_at, times_seen) "
                "VALUES (?, ?, ?, ?, ?, ?, 1)",
                (key, tracking_code, sender, subject, now, now),
            )
            conn.commit()
            return True
        finally:
            conn.close()

    @staticmethod
    def record_verified_provider_contact(
        provider_name: str,
        billing_email: str,
        npi: Optional[str] = None,
        state: Optional[str] = None,
        source: str = "reply_verified",
    ) -> None:
        """Upserts a reply-verified hospital billing email into the DB directory."""
        name = (provider_name or "").strip()
        addr = (billing_email or "").strip().lower()
        if not name or "@" not in addr or addr.endswith(".example"):
            return
        key = " ".join(re.sub(r"[^a-z0-9]+", " ", name.lower()).split())
        if not key:
            return
        now = datetime.now(timezone.utc).isoformat()
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            """
            INSERT INTO verified_provider_contacts (provider_key, provider_name, billing_email, npi, state, source, verified_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(provider_key) DO UPDATE SET
                billing_email = excluded.billing_email,
                npi = COALESCE(excluded.npi, verified_provider_contacts.npi),
                state = COALESCE(excluded.state, verified_provider_contacts.state),
                source = excluded.source,
                verified_at = excluded.verified_at
            """,
            (key, name, addr, (npi or "").strip() or None, (state or "").strip().upper() or None, source, now),
        )
        conn.commit()
        conn.close()

    @staticmethod
    def find_verified_provider_contact(provider_name: str) -> Optional[Dict[str, Any]]:
        """Looks up a reply-verified provider email by normalized provider name."""
        key = " ".join(re.sub(r"[^a-z0-9]+", " ", (provider_name or "").lower()).split())
        if not key:
            return None
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            "SELECT provider_name, billing_email, npi, state, source, verified_at FROM verified_provider_contacts WHERE provider_key = ?",
            (key,),
        )
        row = cursor.fetchone()
        conn.close()
        return dict(row) if row else None

    @staticmethod
    def list_unmatched_replies(include_resolved: bool = False) -> List[Dict[str, Any]]:
        """Dead replies on record, newest first.

        Unresolved by default: the list is a worklist, and one that still
        carries everything ever dismissed is a list nobody opens. Pass
        include_resolved to see the history.
        """
        conn = get_connection()
        cursor = conn.cursor()
        if include_resolved:
            cursor.execute("SELECT * FROM unmatched_replies ORDER BY first_seen_at DESC")
        else:
            cursor.execute(
                "SELECT * FROM unmatched_replies WHERE resolved_at IS NULL ORDER BY first_seen_at DESC"
            )
        rows = [dict(r) for r in cursor.fetchall()]
        conn.close()
        return rows

    @staticmethod
    def count_unmatched_replies() -> int:
        """Only the unresolved ones.

        This is what /api/health reports, so it has to be answerable:
        counting dismissed rows too would leave the figure stuck above
        zero forever and make the field noise.
        """
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("SELECT COUNT(*) AS n FROM unmatched_replies WHERE resolved_at IS NULL")
        row = cursor.fetchone()
        conn.close()
        return int(dict(row)["n"]) if row else 0

    @staticmethod
    def is_unmatched_reply_resolved(message_key: str) -> bool:
        """Whether this exact message has already been dismissed.

        The poller asks before recording, so a dismissed reply sitting in
        the inbox is not dragged back onto the worklist by the next sync.
        """
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            "SELECT resolved_at FROM unmatched_replies WHERE message_key = ?", (message_key,)
        )
        row = cursor.fetchone()
        conn.close()
        return bool(row and dict(row).get("resolved_at"))

    @staticmethod
    def resolve_unmatched_reply(message_key: str, reason: str = "") -> bool:
        """Closes one dead reply. False when there is no such row.

        Deliberately not a delete. What was dismissed, when, and why is
        the only record that a reply arrived and was judged unprocessable
        -- and the message itself usually stays in the mailbox, so the
        row is also what stops it being re-raised on the next poll.
        """
        now = datetime.now(timezone.utc).isoformat()
        conn = get_connection()
        cursor = conn.cursor()
        try:
            cursor.execute(
                "UPDATE unmatched_replies SET resolved_at = ?, resolved_reason = ? "
                "WHERE message_key = ? AND resolved_at IS NULL",
                (now, reason or "dismissed", message_key),
            )
            conn.commit()
            return cursor.rowcount > 0
        finally:
            conn.close()
