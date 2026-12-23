"""They paid the completion fee and the engine refused to write it down.

Reported 2026-12-23: "the new bill received, and payment made but still
can't view the new bill", and then, after the viewer was fixed, "the bill
is uploaded on the flow now but when click on view and download nothing is
coming up".

Case ca38e385 in production. Stripe took the $54.99 success fee at 14:37
UTC. The engine's record read:

    status                  IN_REVIEW
    completion_fee          60
    completion_paid         false
    revised_bill_available  true

Two faults, in that order.

1. `AWAITING_COMPLETION_FEE` is not protected from being overwritten. The
   bill arrived, the status was set, and then the billing office sent one
   more note -- classified GENERAL_INQUIRY, which the status map sends to
   IN_REVIEW. `SETTLEMENT_AGREED` has an explicit guard against exactly
   this; the status after it had none, so the one piece of state saying a
   fee was due was erased by a thank-you.

2. `pay_completion_fee` refused anything whose status was not
   `AWAITING_COMPLETION_FEE`, with 400 "No completion fee is due right
   now." So the Stripe webhook's unlock failed, the PDF route's repair
   (PR #117) failed the same way, and nothing left in the system would
   ever unlock the document the client had bought.

The money had already moved. A route that records a payment must key off
whether the fee is OWED -- a stored bill and a fee worked out for it --
not off a label that a later email can change. It still refuses a
negotiation with no bill and no fee, because that is the thing the gate
was ever for.

Every test here fails against the old code.
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient

from database import NegotiationRepository
from engine import negotiator as negotiator_module
from engine.negotiator import receive_revised_bill
from server import app

client = TestClient(app)

ACCOUNT = "FEE-PAID-1"
SETTLED = 400.00
TOTAL = 1200.00


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    """Heuristic classifier, no model and no network."""
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")


def _negotiation() -> dict:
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
    NegotiationRepository.update_fields(
        started["id"], status="SETTLEMENT_AGREED", settled_amount=SETTLED
    )
    return NegotiationRepository.get_negotiation(started["id"])


def _awaiting_fee() -> dict:
    """A negotiation whose corrected bill has arrived and whose fee is due."""
    neg = _negotiation()
    receive_revised_bill(
        neg,
        f"Corrected statement for account {ACCOUNT}. Balance due ${SETTLED:,.2f}.",
        pdf_path=None,
        check=None,
    )
    out = NegotiationRepository.get_negotiation(neg["id"])
    # The precondition for everything below: the engine itself decided a
    # fee was owed here.
    assert out["status"] == "AWAITING_COMPLETION_FEE"
    assert float(out["completion_fee"]) > 0
    return out


def _reply(neg: dict, text: str) -> None:
    service = negotiator_module.NegotiationService(api_key="")
    asyncio.run(
        service.analyze_hospital_response(
            negotiation_id=neg["id"],
            hospital_message_text=text,
            sender_email="billing@riverside-demo.test",
            subject=f"Re: Formal Billing Dispute [{neg['tracking_code']}]",
        )
    )


# --- fault 1: a thank-you must not erase the fee ---------------------------

# What the billing office actually sends after the corrected statement.
# None of these say anything about the fee, and none of them should move
# the case.
POLITE_NOTES = [
    "Thanks, let us know if you need anything else.",
    "You're welcome. Have a good day.",
    "Received, thank you for confirming.",
]


class TestTheStatusStopsLying:
    @pytest.mark.parametrize("note", POLITE_NOTES)
    def test_a_later_note_does_not_move_a_case_off_the_fee(self, note) -> None:
        neg = _awaiting_fee()
        _reply(neg, note)
        assert (
            NegotiationRepository.get_negotiation(neg["id"])["status"]
            == "AWAITING_COMPLETION_FEE"
        )

    def test_a_later_note_does_not_reopen_a_completed_case(self) -> None:
        neg = _awaiting_fee()
        NegotiationRepository.update_fields(neg["id"], status="COMPLETED", completion_paid=1)
        _reply(NegotiationRepository.get_negotiation(neg["id"]), POLITE_NOTES[0])
        assert NegotiationRepository.get_negotiation(neg["id"])["status"] == "COMPLETED"

    def test_the_fee_itself_survives_the_later_note(self) -> None:
        # The figure and the stored bill are what the payment route now
        # keys off, so losing either would reopen the same hole.
        neg = _awaiting_fee()
        fee = float(neg["completion_fee"])
        _reply(neg, POLITE_NOTES[0])
        after = NegotiationRepository.get_negotiation(neg["id"])
        assert float(after["completion_fee"]) == fee
        assert after["revised_bill_available"] is True


# --- fault 2: the payment is recorded whatever the label says --------------


class TestThePaymentIsRecorded:
    def test_a_case_whose_status_drifted_still_accepts_the_payment(self) -> None:
        neg = _awaiting_fee()
        # Exactly the production state of ca38e385: the bill is here, the
        # fee is worked out, and the label says something else.
        NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW")
        r = client.post(
            f"/api/negotiations/{neg['id']}/pay/completion",
            json={"payment_reference": "pi_test_drifted"},
        )
        assert r.status_code == 200, r.text
        after = NegotiationRepository.get_negotiation(neg["id"])
        assert after["completion_paid"] is True
        assert after["status"] == "COMPLETED"
        assert after["completion_payment_ref"] == "pi_test_drifted"

    def test_the_bill_opens_once_the_drifted_payment_is_recorded(self) -> None:
        # The whole point of recording it. Text-only, which is how this
        # bill arrived -- so the text route is the one that must answer.
        neg = _awaiting_fee()
        NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW")
        assert client.get(f"/api/negotiations/{neg['id']}/revised-bill").status_code == 402
        client.post(
            f"/api/negotiations/{neg['id']}/pay/completion",
            json={"payment_reference": "pi_test_opens"},
        )
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill")
        assert r.status_code == 200
        assert ACCOUNT in r.json()["revised_bill_markdown"]

    def test_a_case_still_at_the_fee_status_is_unaffected(self) -> None:
        neg = _awaiting_fee()
        r = client.post(
            f"/api/negotiations/{neg['id']}/pay/completion",
            json={"payment_reference": "pi_test_normal"},
        )
        assert r.status_code == 200
        assert NegotiationRepository.get_negotiation(neg["id"])["completion_paid"] is True

    def test_paying_twice_is_still_idempotent(self) -> None:
        neg = _awaiting_fee()
        first = client.post(
            f"/api/negotiations/{neg['id']}/pay/completion",
            json={"payment_reference": "pi_test_first"},
        )
        assert first.status_code == 200
        second = client.post(
            f"/api/negotiations/{neg['id']}/pay/completion",
            json={"payment_reference": "pi_test_second"},
        )
        assert second.status_code == 200
        # The reference of the payment that actually unlocked it stands.
        assert (
            NegotiationRepository.get_negotiation(neg["id"])["completion_payment_ref"]
            == "pi_test_first"
        )


class TestWhatIsStillRefused:
    def test_a_case_with_no_bill_and_no_fee_is_refused(self) -> None:
        # The gate's real job, and it still does it. Nothing has arrived
        # and nothing is owed, so there is no payment to record.
        neg = _negotiation()
        r = client.post(f"/api/negotiations/{neg['id']}/pay/completion", json={})
        assert r.status_code == 400
        assert NegotiationRepository.get_negotiation(neg["id"])["completion_paid"] is False

    def test_a_fee_with_no_bill_behind_it_is_refused(self) -> None:
        # A figure on the row is not evidence the document arrived. #87 is
        # the whole reason this distinction is load-bearing: a promise of
        # a bill once billed the client for a document nobody had sent.
        neg = _negotiation()
        NegotiationRepository.update_fields(neg["id"], completion_fee=60.0, status="IN_REVIEW")
        r = client.post(f"/api/negotiations/{neg['id']}/pay/completion", json={})
        assert r.status_code == 400
        assert NegotiationRepository.get_negotiation(neg["id"])["completion_paid"] is False

    def test_a_bill_with_no_fee_behind_it_is_refused(self) -> None:
        neg = _negotiation()
        NegotiationRepository.update_fields(
            neg["id"], revised_bill_markdown="Corrected.", completion_fee=0.0, status="IN_REVIEW"
        )
        r = client.post(f"/api/negotiations/{neg['id']}/pay/completion", json={})
        assert r.status_code == 400

    def test_an_unknown_negotiation_is_still_a_404(self) -> None:
        r = client.post("/api/negotiations/not-a-real-id/pay/completion", json={})
        assert r.status_code == 404
