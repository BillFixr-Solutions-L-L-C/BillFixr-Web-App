"""The bill was in the mailbox all along, and the poller kept skipping it.

Storing a provider's attachments fixed every reply that arrives from now
on. It fixed nothing for the case that prompted the report, and the
engine's own logs say why:

    2026-12-23T18:59:26Z [INBOUND] Ignored 5 attachment(s) this poller
    cannot read: 1001281045.jpg (image/jpeg), 1001281044.jpg
    (image/jpeg), 1001281048.jpg (image/jpeg), ...

Five phone photos of a five-page itemised bill -- the provider had sent
the document, and said so: "The new bill is attached below". That line
repeats across poll after poll in the log, because this poller re-reads
the latest messages in the mailbox on every run and marks nothing seen.
Attachment storage went live at 20:32Z; the reply was recorded at 18:46Z.
So the row existed with an empty list, the files sat in the inbox, and
the dedupe check skipped the message before anything could look at them.
It would have done that forever.

A reply recorded before its files were kept now has them filled in on the
next poll, without re-running the analysis -- the message has already
been classified, answered and acted on, and running it again would spend
a model call and risk a second letter.

THE GUARD THAT MATTERS: the corrected bill is excluded. That document is
what the completion fee buys, and it is the one message whose text is
replaced by a placeholder for exactly that reason. Backfilling its file
would hand it over through a route that checks no fee.
"""

from __future__ import annotations

import asyncio
import io
import json
from email.message import EmailMessage

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from database import NegotiationRepository, get_connection
from engine.inbound_poller import InboundEmailPoller
from engine.negotiator import REVISED_BILL_PLACEHOLDER
from server import app

client = TestClient(app)


def _png() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (30, 15), (250, 250, 250)).save(buf, format="PNG")
    return buf.getvalue()


def _files(count: int = 5) -> list[dict]:
    return [
        {
            "filename": f"100128104{i}.jpg",
            "media_type": "image/jpeg",
            "kind": "image",
            "content": _png(),
        }
        for i in range(count)
    ]


def _negotiation() -> dict:
    audit = {
        "provider_name": "Test Hospital",
        "patient_name": "Test Patient",
        "account_number": "BACKFILL-1",
        "total_billed": 1200.0,
        "patient_due": 1200.0,
        "issues": [],
    }
    started = client.post(
        "/api/negotiations/start",
        json={
            "audit_result": audit,
            "initial_offer": 400.0,
            "dispute_letter": "",
            "hospital_email": "billing@riverside-demo.test",
            "commitment_paid": True,
        },
    ).json()
    return NegotiationRepository.get_negotiation(started["id"])


def _reply(neg: dict, body: str = "The new bill is attached below", attachments=None) -> dict:
    """A reply recorded the way the poller recorded it before 20:32Z."""
    return NegotiationRepository.add_message(
        negotiation_id=neg["id"],
        direction="INBOUND",
        sender="billing@provider.example",
        recipient="Test Patient",
        subject=f"Re: Dispute [{neg['tracking_code']}]",
        content_markdown=body,
        analysis={"category": "ITEMIZED_BILL_PROVIDED"},
        status="RECEIVED",
        message_id_header="<in-1@provider.example>",
        attachments=attachments,
    )


def _stored(message_id: str):
    # Through a cursor, the way every writer in database.py does it.
    # `conn.execute(...)` is a SQLite convenience the Postgres wrapper
    # does not have, and reaching for it here passed locally and failed
    # on Postgres -- a test helper taking a shortcut the real code never
    # takes.
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute(
        "SELECT attachments_json FROM negotiation_messages WHERE id = ?", (message_id,)
    )
    row = cursor.fetchone()
    conn.close()
    return json.loads((row["attachments_json"] if row else None) or "[]")


def _message(neg_id: str, message_id: str) -> dict:
    neg = NegotiationRepository.get_negotiation(neg_id)
    return next(m for m in neg["messages"] if m["id"] == message_id)


class TestTheFilesAreFilledIn:
    def test_a_reply_recorded_without_its_files_gets_them(self):
        # The reported case exactly: the row exists, the photos are still
        # in the inbox, and every poll threw them away again.
        neg = _negotiation()
        msg = _reply(neg)
        assert _message(neg["id"], msg["id"])["attachments"] == []

        filled = NegotiationRepository.backfill_message_attachments(msg["id"], _files())

        assert filled == 5
        attachments = _message(neg["id"], msg["id"])["attachments"]
        assert [a["filename"] for a in attachments] == [f"100128104{i}.jpg" for i in range(5)]
        assert all(a["media_type"] == "image/jpeg" for a in attachments)
        assert all(a["size"] > 0 for a in attachments)

    def test_the_bytes_are_kept_and_servable(self):
        neg = _negotiation()
        msg = _reply(neg)
        NegotiationRepository.backfill_message_attachments(msg["id"], _files(2))

        found = NegotiationRepository.get_message_attachment(neg["id"], msg["id"], 0)
        assert found is not None
        assert found["content"] == _png()
        assert found["media_type"] == "image/jpeg"

    def test_the_poller_fills_a_skipped_reply_instead_of_dropping_it(self):
        # The whole path, through the poller's own helper: a message it
        # has already recorded no longer means "nothing to do here".
        neg = _negotiation()
        msg = _reply(neg)
        recorded = _message(neg["id"], msg["id"])

        InboundEmailPoller()._backfill_attachments(recorded, _files(3), neg["tracking_code"])

        assert len(_message(neg["id"], msg["id"])["attachments"]) == 3

    def test_the_bytes_never_ride_along_on_the_negotiation(self):
        neg = _negotiation()
        msg = _reply(neg)
        NegotiationRepository.backfill_message_attachments(msg["id"], _files())

        body = json.dumps(NegotiationRepository.get_negotiation(neg["id"]))
        assert "content_b64" not in body
        assert "attachments_json" not in body


class TestTheFeeIsStillTheFee:
    def test_the_corrected_bill_is_never_backfilled(self):
        # The one message whose file the completion fee withholds. Its
        # text is a placeholder for precisely that reason, and attaching
        # its file would publish it through a route with no fee check.
        neg = _negotiation()
        msg = _reply(neg, body=REVISED_BILL_PLACEHOLDER)
        recorded = _message(neg["id"], msg["id"])

        InboundEmailPoller()._backfill_attachments(recorded, _files(), neg["tracking_code"])

        assert _stored(msg["id"]) == []
        assert _message(neg["id"], msg["id"])["attachments"] == []

    def test_the_placeholder_is_recognised_through_surrounding_whitespace(self):
        neg = _negotiation()
        msg = _reply(neg, body=f"\n  {REVISED_BILL_PLACEHOLDER}  \n")
        recorded = _message(neg["id"], msg["id"])

        InboundEmailPoller()._backfill_attachments(recorded, _files(), neg["tracking_code"])

        assert _stored(msg["id"]) == []

    def test_an_ordinary_reply_is_not_mistaken_for_the_locked_bill(self):
        neg = _negotiation()
        msg = _reply(neg, body="Please find the revised bill received and attached.")
        recorded = _message(neg["id"], msg["id"])

        InboundEmailPoller()._backfill_attachments(recorded, _files(2), neg["tracking_code"])

        assert len(_stored(msg["id"])) == 2


class TestItOnlyEverFillsABlank:
    def test_files_already_stored_are_left_alone(self):
        # The positions are how a file is fetched and the web app holds
        # links built from them, so a re-poll must not reorder or
        # duplicate anything.
        neg = _negotiation()
        msg = _reply(neg, attachments=[{"filename": "first.pdf", "media_type": "application/pdf", "content": b"ONE"}])

        filled = NegotiationRepository.backfill_message_attachments(msg["id"], _files())

        assert filled == 0
        stored = _stored(msg["id"])
        assert len(stored) == 1
        assert stored[0]["filename"] == "first.pdf"

    def test_the_poller_does_not_even_ask_when_files_are_present(self, monkeypatch):
        # Asserts the POLLER's own short-circuit, not just the outcome.
        # The write is refused at the database too, so checking only the
        # stored list passes either way and says nothing about this
        # branch -- defence in depth is only worth having if each layer
        # is actually tested.
        neg = _negotiation()
        msg = _reply(neg, attachments=[{"filename": "first.pdf", "media_type": "application/pdf", "content": b"ONE"}])
        recorded = _message(neg["id"], msg["id"])

        calls = []
        monkeypatch.setattr(
            NegotiationRepository,
            "backfill_message_attachments",
            lambda *a, **k: calls.append(a) or 0,
        )
        InboundEmailPoller()._backfill_attachments(recorded, _files(), neg["tracking_code"])

        assert calls == []
        assert [a["filename"] for a in _stored(msg["id"])] == ["first.pdf"]

    def test_the_poller_does_not_ask_about_the_corrected_bill_either(self, monkeypatch):
        neg = _negotiation()
        msg = _reply(neg, body=REVISED_BILL_PLACEHOLDER)
        recorded = _message(neg["id"], msg["id"])

        calls = []
        monkeypatch.setattr(
            NegotiationRepository,
            "backfill_message_attachments",
            lambda *a, **k: calls.append(a) or 0,
        )
        InboundEmailPoller()._backfill_attachments(recorded, _files(), neg["tracking_code"])

        assert calls == []

    def test_a_poll_carrying_no_files_changes_nothing(self):
        neg = _negotiation()
        msg = _reply(neg)

        assert NegotiationRepository.backfill_message_attachments(msg["id"], []) == 0
        assert NegotiationRepository.backfill_message_attachments(msg["id"], None) == 0
        # An attachment the walker produced with no bytes is not a file.
        assert NegotiationRepository.backfill_message_attachments(
            msg["id"], [{"filename": "empty.pdf", "media_type": "application/pdf", "content": b""}]
        ) == 0
        assert _stored(msg["id"]) == []

    def test_an_unknown_message_is_not_an_error(self):
        assert NegotiationRepository.backfill_message_attachments("no-such-message", _files()) == 0


class TestItNeverCostsAPoll:
    def test_nothing_to_fill_is_not_a_failure(self):
        poller = InboundEmailPoller()
        # No recorded message, no files: both are ordinary and neither
        # may raise, because a poll has other mail to get through.
        poller._backfill_attachments(None, _files(), "BFX-TEST")
        poller._backfill_attachments({"id": "x", "content_markdown": "hi"}, [], "BFX-TEST")
        poller._backfill_attachments({"id": "x", "content_markdown": "hi"}, None, "BFX-TEST")

    def test_a_write_that_fails_does_not_stop_the_poll(self, monkeypatch):
        neg = _negotiation()
        msg = _reply(neg)
        recorded = _message(neg["id"], msg["id"])

        def boom(*_a, **_k):
            raise RuntimeError("database is away")

        monkeypatch.setattr(NegotiationRepository, "backfill_message_attachments", boom)
        # Swallowed: a repair must never cost us mail we could have read.
        InboundEmailPoller()._backfill_attachments(recorded, _files(), neg["tracking_code"])
def _raw_email(neg: dict, body: str, files: list[dict]) -> bytes:
    msg = EmailMessage()
    msg["From"] = "billing@provider.example"
    msg["To"] = "advocate@billfixr.com"
    msg["Subject"] = f"Re: Dispute [{neg['tracking_code']}]"
    msg["Message-ID"] = "<in-1@provider.example>"
    msg.set_content(body)
    for f in files:
        msg.add_attachment(f["content"], maintype="image", subtype="jpeg", filename=f["filename"])
    return msg.as_bytes()


class TestThePollerActuallyDoesIt:
    """Through sync_inbound_emails, not through the helper.

    The helper being right is worth nothing if the dedupe branch never
    calls it, and that branch is the one that skipped these files on
    every poll for two hours. Driven through the real IMAP entry point
    with only the socket replaced.
    """

    def _run(self, monkeypatch, neg, body, files):
        poller = InboundEmailPoller()
        monkeypatch.setattr(poller, "is_configured", lambda: True)
        monkeypatch.setattr(
            poller, "_fetch_recent_raw_messages", lambda _n: [_raw_email(neg, body, files)]
        )
        return asyncio.run(poller.sync_inbound_emails(5))

    def test_a_poll_fills_in_the_files_on_a_reply_it_already_has(self, monkeypatch):
        neg = _negotiation()
        msg = _reply(neg)
        assert _message(neg["id"], msg["id"])["attachments"] == []

        processed = self._run(monkeypatch, neg, "The new bill is attached below", _files())

        # Skipped as a duplicate, exactly as before -- no second analysis,
        # no second letter -- and the files are now on the row.
        assert processed == []
        attachments = _message(neg["id"], msg["id"])["attachments"]
        assert len(attachments) == 5
        assert [a["filename"] for a in attachments] == [f"100128104{i}.jpg" for i in range(5)]

    def test_a_poll_does_not_fill_in_the_corrected_bill(self, monkeypatch):
        neg = _negotiation()
        msg = _reply(neg, body=REVISED_BILL_PLACEHOLDER)

        self._run(monkeypatch, neg, REVISED_BILL_PLACEHOLDER, _files())

        assert _stored(msg["id"]) == []

    def test_a_second_poll_leaves_the_first_one_s_files_alone(self, monkeypatch):
        neg = _negotiation()
        msg = _reply(neg)
        self._run(monkeypatch, neg, "The new bill is attached below", _files(3))
        first = _stored(msg["id"])

        self._run(monkeypatch, neg, "The new bill is attached below", _files(5))

        assert _stored(msg["id"]) == first
        assert len(first) == 3
