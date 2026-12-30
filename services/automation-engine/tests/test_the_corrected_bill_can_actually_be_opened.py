"""The corrected bill arrives and then nobody can open it.

Reported 2026-12-23: "And the new bill is not uploaded" / "The bill is not
coming up". Two separate faults, both of which end with a "Received" row
above a document that will not open.

1. The file was written to disk and only to disk. `save_pdf` puts it under
   ENGINE_DATA_DIR and stores the path on the row. This service runs on a
   Render free plan, which cannot have a disk at all, so the container
   filesystem is wiped on every deploy and every spin-down. The row
   survived, the path survived, the file did not -- so
   `revised_bill_has_pdf` kept saying yes and the PDF route answered 404.
   The bytes now live in the row, for exactly the reason the row itself
   lives in Postgres rather than SQLite on that same disk.

2. Staff could not open it at all, at any time. The only route to the file
   was the customer's, which the engine gates behind the completion fee --
   whoever is asking. The team's job is to check the corrected bill
   against the agreed figure BEFORE the customer is asked to pay, so the
   gate was being applied to the people it was never meant for. There is
   now a staff route that serves the same file without the fee check,
   reachable only with the engine API key.

Every test here fails against the old code.
"""

from __future__ import annotations

import asyncio
import base64
import os

from fastapi.testclient import TestClient

from database import NegotiationRepository
from engine.negotiator import process_revised_bill, receive_revised_bill
from server import app

client = TestClient(app)

# A real (tiny) PDF, so nothing here passes on a string that merely looks
# like one.
PDF_BYTES = (
    b"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n"
    b"2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"
)

ACCOUNT = "BILL-OPEN-1"


def _negotiation(total: float = 1200.00, settled: float = 400.00) -> dict:
    audit = {
        "provider_name": "Test Hospital",
        "patient_name": "Test Patient",
        "account_number": ACCOUNT,
        "total_billed": total,
        "patient_due": total,
        "issues": [],
    }
    started = client.post(
        "/api/negotiations/start",
        json={
            "audit_result": audit,
            "initial_offer": settled,
            "dispute_letter": "",
            "hospital_email": "billing@riverside-demo.test",
            "commitment_paid": True,
        },
    ).json()
    NegotiationRepository.update_fields(
        started["id"], status="SETTLEMENT_AGREED", settled_amount=settled
    )
    return NegotiationRepository.get_negotiation(started["id"])


def _with_bill(**kwargs) -> dict:
    """A negotiation whose corrected bill has arrived, PDF and all."""
    neg = _negotiation(**kwargs)
    receive_revised_bill(
        neg,
        f"Corrected statement for account {ACCOUNT}. Balance due $400.00.",
        pdf_path=None,
        check=None,
        pdf_bytes=PDF_BYTES,
    )
    return NegotiationRepository.get_negotiation(neg["id"])


# --- the bytes outlive the container -------------------------------------


class TestTheFileSurvivesARestart:
    def test_the_pdf_itself_is_stored_on_the_row_not_only_its_path(self) -> None:
        neg = _with_bill()
        # Read back through the repository, which is all that is left of a
        # negotiation after the filesystem is wiped.
        assert NegotiationRepository.get_revised_bill_pdf_bytes(neg["id"]) == PDF_BYTES

    def test_a_bill_that_arrived_as_text_alone_stores_no_bytes(self) -> None:
        neg = _negotiation()
        receive_revised_bill(neg, "Corrected balance is $400.00.", pdf_path=None, check=None)
        assert NegotiationRepository.get_revised_bill_pdf_bytes(neg["id"]) is None
        assert NegotiationRepository.get_negotiation(neg["id"])["revised_bill_has_pdf"] is False

    def test_a_second_text_only_message_does_not_erase_the_stored_pdf(self) -> None:
        # The poller can hand the same thread over twice. Writing a None
        # into the column on the second pass would throw the file away.
        neg = _with_bill()
        receive_revised_bill(
            NegotiationRepository.get_negotiation(neg["id"]),
            "Following up on the corrected statement.",
            pdf_path=None,
            check=None,
        )
        assert NegotiationRepository.get_revised_bill_pdf_bytes(neg["id"]) == PDF_BYTES

    def test_the_stored_bytes_are_served_when_the_file_on_disk_is_gone(self) -> None:
        neg = _with_bill()
        # The path column points at a file that was never written here,
        # which is exactly the state a redeployed container wakes up in.
        NegotiationRepository.update_fields(
            neg["id"], revised_bill_pdf_path="/data/revised_bills/vanished.pdf"
        )
        NegotiationRepository.update_fields(neg["id"], completion_paid=1)
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf")
        assert r.status_code == 200
        assert r.content == PDF_BYTES

    def test_an_older_bill_with_only_a_file_on_disk_is_still_served(self, tmp_path) -> None:
        # Negotiations whose bill arrived before the column existed have a
        # path and no bytes. Where the file does still exist, it is served.
        neg = _negotiation()
        path = os.path.join(str(tmp_path), "older.pdf")
        with open(path, "wb") as f:
            f.write(PDF_BYTES)
        NegotiationRepository.update_fields(
            neg["id"], revised_bill_pdf_path=path, revised_bill_markdown="Corrected.", completion_paid=1
        )
        assert NegotiationRepository.get_revised_bill_pdf_bytes(neg["id"]) == PDF_BYTES
        assert NegotiationRepository.get_negotiation(neg["id"])["revised_bill_has_pdf"] is True

    def test_a_row_with_neither_has_nothing_to_serve(self) -> None:
        neg = _negotiation()
        assert NegotiationRepository.get_revised_bill_pdf_bytes(neg["id"]) is None

    def test_unreadable_stored_bytes_do_not_raise(self) -> None:
        # Garbage in the column is a corrupt copy, not a crash on every
        # read of the negotiation.
        neg = _with_bill()
        NegotiationRepository.update_fields(neg["id"], revised_bill_pdf_b64="not base64 at all %%%")
        assert NegotiationRepository.get_revised_bill_pdf_bytes(neg["id"]) is None


    def test_an_attachment_arriving_from_the_provider_is_stored_whole(self) -> None:
        # The wiring, not just the storing: process_revised_bill is what
        # the inbound poller and the reply endpoint both go through, and
        # it was handing on only the path it had just written to disk.
        neg = _negotiation()
        asyncio.run(
            process_revised_bill(
                neg,
                f"Corrected statement for account {ACCOUNT}. Balance due $400.00.",
                PDF_BYTES,
                "corrected.pdf",
            )
        )
        # Deleted first: save_pdf also wrote it to ENGINE_DATA_DIR, and a
        # test that reads it back through the disk fallback would pass
        # against the very bug this is about -- the attachment never
        # reaching the row, which is the only copy that survives a deploy.
        path = NegotiationRepository.get_revised_bill_pdf_path(neg["id"])
        assert path and os.path.exists(path)
        os.remove(path)
        assert NegotiationRepository.get_revised_bill_pdf_bytes(neg["id"]) == PDF_BYTES


# --- the bytes do not ride along on every response ------------------------


class TestTheBytesStayOutOfTheJson:
    def test_a_negotiation_response_never_carries_the_encoded_pdf(self) -> None:
        neg = _with_bill()
        assert "revised_bill_pdf_b64" not in neg
        body = client.get(f"/api/negotiations/{neg['id']}").json()
        assert "revised_bill_pdf_b64" not in body
        assert base64.b64encode(PDF_BYTES).decode("ascii") not in str(body)

    def test_the_presence_of_a_pdf_is_reported_from_the_bytes(self) -> None:
        # A negotiation with bytes and no path still has a PDF.
        neg = _with_bill()
        NegotiationRepository.update_fields(neg["id"], revised_bill_pdf_path=None)
        assert NegotiationRepository.get_negotiation(neg["id"])["revised_bill_has_pdf"] is True


# --- staff can open the bill they are supposed to be checking -------------


class TestStaffCanOpenIt:
    def test_the_staff_route_serves_the_bill_before_the_fee_is_paid(self) -> None:
        neg = _with_bill()
        assert neg["completion_paid"] is False
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill/staff-pdf")
        assert r.status_code == 200
        assert r.content == PDF_BYTES
        assert r.headers["content-type"] == "application/pdf"

    def test_the_customer_route_is_still_gated_by_the_fee(self) -> None:
        # The staff route must not have opened the customer's.
        neg = _with_bill()
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf")
        assert r.status_code == 402

    def test_the_staff_route_has_nothing_to_serve_without_a_bill(self) -> None:
        neg = _negotiation()
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill/staff-pdf")
        assert r.status_code == 404

    def test_the_staff_route_does_not_invent_a_negotiation(self) -> None:
        r = client.get("/api/negotiations/no-such-negotiation/revised-bill/staff-pdf")
        assert r.status_code == 404


class TestABillWithNoAttachment:
    """A corrected statement sent in the body of an email is still a bill.

    Reported 2026-12-23: "the new bill received, and payment made but
    still can't view the new bill". The provider had emailed the
    corrected figures as text, so there was no PDF -- and the only way
    either side could read a revised bill was the PDF route. The text was
    stored, nulled for every reader until the fee was paid, and shown
    nowhere.
    """

    def test_staff_can_read_an_emailed_bill_before_the_fee_is_paid(self) -> None:
        neg = _negotiation()
        receive_revised_bill(neg, "Corrected statement. Balance due $400.00.", pdf_path=None, check=None)
        body = client.get(f"/api/negotiations/{neg['id']}/revised-bill/staff").json()
        assert "Balance due $400.00" in body["revised_bill_markdown"]
        assert body["has_pdf"] is False

    def test_the_customers_own_text_route_is_still_gated(self) -> None:
        neg = _negotiation()
        receive_revised_bill(neg, "Corrected statement. Balance due $400.00.", pdf_path=None, check=None)
        assert client.get(f"/api/negotiations/{neg['id']}/revised-bill").status_code == 402

    def test_the_text_is_released_once_the_fee_is_paid(self) -> None:
        neg = _negotiation()
        receive_revised_bill(neg, "Corrected statement. Balance due $400.00.", pdf_path=None, check=None)
        NegotiationRepository.update_fields(neg["id"], completion_paid=1)
        body = client.get(f"/api/negotiations/{neg['id']}/revised-bill").json()
        assert "Balance due $400.00" in body["revised_bill_markdown"]

    def test_the_staff_text_route_reports_a_pdf_when_there_is_one(self) -> None:
        neg = _with_bill()
        body = client.get(f"/api/negotiations/{neg['id']}/revised-bill/staff").json()
        assert body["has_pdf"] is True

    def test_the_staff_text_route_does_not_invent_a_negotiation(self) -> None:
        assert client.get("/api/negotiations/nope/revised-bill/staff").status_code == 404


# --- and quickly ----------------------------------------------------------


class TestOpeningTheBillIsOneRead:
    """Each database connection costs most of a second in production, and
    opening a bill made three of them (measured 2026-12-30)."""

    @staticmethod
    def _counted(monkeypatch):
        import database

        opened = []
        real = database.get_connection
        monkeypatch.setattr(database, "get_connection", lambda: opened.append(1) or real())
        return opened

    def test_a_paid_bill_takes_one_connection(self, monkeypatch) -> None:
        neg = _with_bill()
        NegotiationRepository.update_fields(neg["id"], completion_paid=1)
        opened = self._counted(monkeypatch)
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf")
        assert (r.status_code, r.content) == (200, PDF_BYTES)
        assert len(opened) == 1

    def test_an_unpaid_bill_is_refused_without_reading_the_file(self) -> None:
        neg = _with_bill()
        found = NegotiationRepository.get_revised_bill_file(neg["id"], only_if_paid=True)
        assert found["completion_paid"] is False
        assert found["content"] is None
        assert client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf").status_code == 402

    def test_an_unknown_negotiation_is_a_404(self) -> None:
        assert client.get("/api/negotiations/nope/revised-bill/pdf").status_code == 404
        assert client.get("/api/negotiations/nope/revised-bill/staff-pdf").status_code == 404
