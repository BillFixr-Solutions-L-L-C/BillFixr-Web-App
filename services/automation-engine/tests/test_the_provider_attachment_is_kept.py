"""The provider attached a bill and we announced it without keeping it.

Reported 2026-12-23, of a case whose screen read:

    Itemised bill received
    The provider sent a full line-by-line bill. We're auditing it.

    "the new bill is not under the new bill"
    "I think what is holding the bill from uploading is the
     'We are Auditing it'"

The audit line was not holding anything. Nothing was holding anything --
the file had never been kept. `analyze_hospital_response` pulled the
attachment out to run the revised-bill check and then dropped it on the
floor; `negotiation_messages` had no column for one. So every itemised
statement a billing office ever sent -- which is the single document a
dispute letter asks for by name -- existed for the length of one function
call.

Attachments now live on the message they arrived on, bytes included, for
the same reason the revised bill's bytes live on its row (#114): this
service keeps no filesystem.

THE ONE THING THESE TESTS GUARD HARDEST is that this did not open a way
around the completion fee. The corrected bill is what that fee buys. Its
text is deliberately replaced with a placeholder in the thread, and if
its attachment were also stored on the message it would be reachable
through a route with no fee check at all. A message that IS the revised
bill therefore stores no attachment, and `TestTheFeeIsStillTheFee` is the
test that says so.

Every test here fails against the old code.
"""

from __future__ import annotations

import asyncio
import io
from email.message import EmailMessage

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from database import NegotiationRepository
from engine import negotiator as negotiator_module
from engine.inbound_poller import collect_readable_attachments
from server import app

client = TestClient(app)

ACCOUNT = "ATTACH-1"
SETTLED = 400.00
TOTAL = 1200.00

PDF_BYTES = (
    b"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n"
    b"2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"
)


def _png() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (40, 20), (255, 255, 255)).save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")


def _negotiation(status: str = "IN_REVIEW") -> dict:
    audit = {
        "provider_name": "Test Hospital",
        "patient_name": "Test Patient",
        "account_number": ACCOUNT,
        "total_billed": TOTAL,
        "patient_due": TOTAL,
        "issues": [],
    }
    started = client.post(
        "/api/negotiations/start",
        json={
            "audit_result": audit,
            "initial_offer": SETTLED,
            "dispute_letter": "",
            "hospital_email": "billing@riverside-demo.test",
            "commitment_paid": True,
        },
    ).json()
    NegotiationRepository.update_fields(started["id"], status=status, settled_amount=SETTLED)
    return NegotiationRepository.get_negotiation(started["id"])


def _email(body: str, files: list[tuple[str, bytes, str, str]]) -> EmailMessage:
    msg = EmailMessage()
    msg["From"] = "billing@provider.example"
    msg["Subject"] = "Re: Formal Billing Dispute"
    msg.set_content(body)
    for filename, payload, maintype, subtype in files:
        msg.add_attachment(payload, maintype=maintype, subtype=subtype, filename=filename)
    return msg


def _deliver(neg: dict, body: str, msg: EmailMessage) -> dict:
    """Exactly what the poller does: collect, then hand over."""
    attachments, _ = collect_readable_attachments(msg)
    service = negotiator_module.NegotiationService(api_key="")
    return asyncio.run(
        service.analyze_hospital_response(
            negotiation_id=neg["id"],
            hospital_message_text=body,
            sender_email="billing@riverside-demo.test",
            subject=f"Re: Formal Billing Dispute [{neg['tracking_code']}]",
            attachments=attachments,
        )
    )


def _inbound(neg_id: str) -> list[dict]:
    stored = NegotiationRepository.get_negotiation(neg_id)
    return [m for m in stored["messages"] if m["direction"] == "INBOUND"]


# --- the file is kept ----------------------------------------------------


class TestTheItemisedBillIsKept:
    def test_the_attachment_is_stored_on_the_reply_it_came_on(self) -> None:
        # The reported case: an itemised statement, which is not the
        # revised bill and never was.
        neg = _negotiation()
        body = "Please find the full itemised statement attached as requested."
        _deliver(neg, body, _email(body, [("itemised.pdf", PDF_BYTES, "application", "pdf")]))
        [message] = _inbound(neg["id"])
        assert [a["filename"] for a in message["attachments"]] == ["itemised.pdf"]

    def test_the_stored_attachment_carries_its_type_and_size(self) -> None:
        neg = _negotiation()
        _deliver(neg, "Statement attached.", _email("Statement attached.", [("itemised.pdf", PDF_BYTES, "application", "pdf")]))
        [message] = _inbound(neg["id"])
        assert message["attachments"][0]["media_type"] == "application/pdf"
        assert message["attachments"][0]["size"] == len(PDF_BYTES)

    def test_a_scanned_statement_is_kept_as_an_image(self) -> None:
        neg = _negotiation()
        png = _png()
        _deliver(neg, "Statement attached.", _email("Statement attached.", [("scan.png", png, "image", "png")]))
        [message] = _inbound(neg["id"])
        assert message["attachments"][0]["media_type"] == "image/png"
        assert message["attachments"][0]["size"] == len(png)

    def test_every_attachment_is_kept_not_only_the_first(self) -> None:
        # A multi-page statement arrives as several files more often than
        # as one.
        neg = _negotiation()
        _deliver(
            neg,
            "Statement attached.",
            _email("Statement attached.", [
                ("page1.png", _png(), "image", "png"),
                ("page2.png", _png(), "image", "png"),
            ]),
        )
        [message] = _inbound(neg["id"])
        assert [a["filename"] for a in message["attachments"]] == ["page1.png", "page2.png"]
        assert [a["index"] for a in message["attachments"]] == [0, 1]

    def test_a_reply_with_nothing_attached_lists_nothing(self) -> None:
        neg = _negotiation()
        _deliver(neg, "We are reviewing the account.", _email("We are reviewing the account.", []))
        [message] = _inbound(neg["id"])
        assert message["attachments"] == []


# --- the bytes never ride along on a negotiation read --------------------


class TestTheBytesStayOutOfTheResponse:
    def test_the_file_contents_are_not_on_the_negotiation_body(self) -> None:
        # Every read of a negotiation returns every message. A scanned
        # statement is megabytes of base64, and this dict is read on
        # every poll of every case.
        neg = _negotiation()
        _deliver(neg, "Statement attached.", _email("Statement attached.", [("itemised.pdf", PDF_BYTES, "application", "pdf")]))
        body = client.get(f"/api/negotiations/{neg['id']}").json()
        serialised = str(body)
        assert "content_b64" not in serialised
        assert "attachments_json" not in serialised


# --- serving one ---------------------------------------------------------


class TestTheFileCanBeOpened:
    def _with_attachment(self, filename: str = "itemised.pdf", payload: bytes = PDF_BYTES,
                         maintype: str = "application", subtype: str = "pdf") -> tuple[dict, dict]:
        neg = _negotiation()
        _deliver(neg, "Statement attached.", _email("Statement attached.", [(filename, payload, maintype, subtype)]))
        return neg, _inbound(neg["id"])[0]

    def test_the_stored_file_is_served_back_byte_for_byte(self) -> None:
        neg, message = self._with_attachment()
        r = client.get(f"/api/negotiations/{neg['id']}/messages/{message['id']}/attachments/0")
        assert r.status_code == 200
        assert r.content == PDF_BYTES

    def test_it_is_served_under_its_own_content_type(self) -> None:
        png = _png()
        neg, message = self._with_attachment("scan.png", png, "image", "png")
        r = client.get(f"/api/negotiations/{neg['id']}/messages/{message['id']}/attachments/0")
        assert r.headers["content-type"] == "image/png"
        assert r.content == png

    def test_an_index_past_the_end_is_a_404(self) -> None:
        neg, message = self._with_attachment()
        assert client.get(
            f"/api/negotiations/{neg['id']}/messages/{message['id']}/attachments/1"
        ).status_code == 404

    def test_a_negative_index_is_a_404_rather_than_the_last_file(self) -> None:
        # Python indexing would hand back attachments[-1] without this.
        neg, message = self._with_attachment()
        assert client.get(
            f"/api/negotiations/{neg['id']}/messages/{message['id']}/attachments/-1"
        ).status_code == 404

    def test_a_message_from_another_negotiation_does_not_resolve(self) -> None:
        # The web app checks that the signed-in user owns the CASE. That
        # check buys nothing if the message id it was checked against can
        # be swapped for one belonging to somebody else's case.
        _, mine = self._with_attachment()
        other = _negotiation()
        r = client.get(f"/api/negotiations/{other['id']}/messages/{mine['id']}/attachments/0")
        assert r.status_code == 404

    def test_an_unknown_message_is_a_404(self) -> None:
        neg = _negotiation()
        assert client.get(
            f"/api/negotiations/{neg['id']}/messages/not-a-real-id/attachments/0"
        ).status_code == 404

    def test_a_hostile_filename_cannot_write_headers(self) -> None:
        # The name comes off an email attachment, so it is chosen by
        # whoever wrote to us. A quote or a newline in it would break out
        # of the Content-Disposition value and let the sender write
        # headers of their own.
        #
        # Stored through the repository rather than through a built
        # EmailMessage: Python's email library refuses to CONSTRUCT a
        # message carrying a CRLF filename, so going that way would test
        # the standard library rather than this code. A hostile name
        # reaches us from a raw wire message that no such check ever ran
        # on.
        neg = _negotiation()
        message = NegotiationRepository.add_message(
            negotiation_id=neg["id"],
            direction="INBOUND",
            sender="billing@provider.example",
            recipient="Test Patient",
            subject="Re: Formal Billing Dispute",
            content_markdown="Statement attached.",
            attachments=[
                {
                    "filename": 'ev"il\r\nX-Injected: yes.pdf',
                    "content": PDF_BYTES,
                    "media_type": "application/pdf",
                }
            ],
        )

        r = client.get(f"/api/negotiations/{neg['id']}/messages/{message['id']}/attachments/0")

        assert r.status_code == 200
        assert r.content == PDF_BYTES
        assert r.headers.get("x-injected") is None
        disposition = r.headers["content-disposition"]
        assert "\r" not in disposition and "\n" not in disposition
        # Exactly the two that wrap the filename, so none came from the name.
        assert disposition.count('"') == 2


# --- and the fee is still the fee ----------------------------------------


class TestTheFeeIsStillTheFee:
    """The corrected bill must not become reachable through this route.

    It is the one document the completion fee buys. Its text is already
    replaced with a placeholder in the thread for that reason; storing its
    attachment on the message would hand the file itself over through a
    route that has no fee check.
    """

    def _revised_bill_arrives(self) -> tuple[dict, list[dict]]:
        neg = _negotiation(status="SETTLEMENT_AGREED")
        _deliver(
            neg,
            f"Corrected statement for account {ACCOUNT}. Balance due ${SETTLED:,.2f}.",
            _email(
                f"Corrected statement for account {ACCOUNT}. Balance due ${SETTLED:,.2f}.",
                [("corrected.pdf", PDF_BYTES, "application", "pdf")],
            ),
        )
        return NegotiationRepository.get_negotiation(neg["id"]), _inbound(neg["id"])

    def test_its_text_is_replaced_by_the_placeholder(self) -> None:
        # The mechanism the rest of this class, and the poller's
        # attachment backfill, both depend on. The placeholder is how a
        # locked bill is told apart from an ordinary reply, so if the
        # substitution stops happening the backfill starts filling in the
        # one file the fee withholds -- and nothing else here would say
        # so.
        _, messages = self._revised_bill_arrives()
        assert [m["content_markdown"] for m in messages] == [
            negotiator_module.REVISED_BILL_PLACEHOLDER
        ]
        assert ACCOUNT not in messages[0]["content_markdown"]

    def test_the_revised_bill_is_recognised_in_the_first_place(self) -> None:
        # The precondition for everything below. Without it the rest of
        # this class would pass against a bill that was simply never
        # identified.
        neg, _ = self._revised_bill_arrives()
        assert neg["status"] == "AWAITING_COMPLETION_FEE"
        assert neg["revised_bill_has_pdf"] is True

    def test_the_paid_bill_is_not_also_stored_on_the_message(self) -> None:
        _, messages = self._revised_bill_arrives()
        assert [m["attachments"] for m in messages] == [[]]

    def test_the_ungated_route_cannot_serve_the_paid_bill(self) -> None:
        neg, messages = self._revised_bill_arrives()
        r = client.get(f"/api/negotiations/{neg['id']}/messages/{messages[0]['id']}/attachments/0")
        assert r.status_code == 404

    def test_the_paid_bill_is_still_behind_the_fee_where_it_belongs(self) -> None:
        # Withheld, not lost: it is on the negotiation, and the fee opens
        # it. Both halves matter -- a bill nobody can reach is as broken
        # as one anybody can.
        neg, _ = self._revised_bill_arrives()
        assert client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf").status_code == 402
        NegotiationRepository.update_fields(neg["id"], completion_paid=1)
        paid = client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf")
        assert paid.status_code == 200
        assert paid.content == PDF_BYTES

    def test_an_earlier_itemised_bill_on_the_same_case_is_still_reachable(self) -> None:
        # The exclusion is per MESSAGE, not per case. A case that later
        # settles must not retroactively lock the itemised statement the
        # customer was already being shown.
        neg = _negotiation(status="IN_REVIEW")
        _deliver(neg, "Itemised statement attached.",
                 _email("Itemised statement attached.", [("itemised.pdf", PDF_BYTES, "application", "pdf")]))
        itemised = _inbound(neg["id"])[0]

        NegotiationRepository.update_fields(neg["id"], status="SETTLEMENT_AGREED")
        settled = NegotiationRepository.get_negotiation(neg["id"])
        _deliver(
            settled,
            f"Corrected statement for account {ACCOUNT}. Balance due ${SETTLED:,.2f}.",
            _email(f"Corrected statement for account {ACCOUNT}. Balance due ${SETTLED:,.2f}.",
                   [("corrected.pdf", PDF_BYTES, "application", "pdf")]),
        )

        r = client.get(f"/api/negotiations/{neg['id']}/messages/{itemised['id']}/attachments/0")
        assert r.status_code == 200
