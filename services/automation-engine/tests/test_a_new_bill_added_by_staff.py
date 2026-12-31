"""A new bill staff add by hand is paid for before the client can open it.

Asked for 2026-12-31. It used to be filed on the web side alone: the
client saw "Pay to open", but the engine knew of no reduction, so the
payment step said nothing was owed and the bill stayed shut.
"""

from __future__ import annotations

import pytest

from database import NegotiationRepository
from engine.payments import completion_fee
from tests.test_a_photographed_bill_is_read_and_withheld import (  # noqa: F401
    ORIGINAL,
    PAGES,
    _deliver,
    _negotiation,
    _offline,
    _photo,
    client,
    vision,
)


def _add(neg: dict, balance: float, content: bytes = b"%PDF-1.4 corrected"):
    return client.post(
        f"/api/negotiations/{neg['id']}/new-bill/staff",
        data={"balance": str(balance)},
        files={"file": ("corrected.pdf", content, "application/pdf")},
    )


def _open(neg: dict):
    return client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf")


def test_it_is_locked_until_the_fee_on_the_real_saving_is_paid():
    neg = _negotiation()
    after = _add(neg, 300.0).json()["negotiation"]

    assert after["status"] == "AWAITING_COMPLETION_FEE"
    assert after["settled_amount"] == 300.0
    assert after["completion_fee"] == completion_fee(ORIGINAL, 300.0)
    assert _open(neg).status_code == 402

    client.post(f"/api/negotiations/{neg['id']}/pay/completion", json={"payment_reference": "pi_x"})
    assert _open(neg).content == b"%PDF-1.4 corrected"


def test_the_client_is_told_it_came_and_what_it_costs():
    neg = _negotiation()
    messages = _add(neg, 300.0).json()["negotiation"]["messages"]

    assert any(m["direction"] == "INBOUND" and not m["attachments"] for m in messages)
    assert any(m["direction"] == "SYSTEM" and "Pay the completion fee" in m["content_markdown"] for m in messages)


@pytest.mark.parametrize("balance", [ORIGINAL, 900.0])
def test_a_bill_that_is_not_lower_is_refused(balance):
    neg = _negotiation()
    refused = _add(neg, balance)
    assert refused.status_code == 409
    assert "not a new bill" in refused.json()["detail"]
    assert NegotiationRepository.get_negotiation(neg["id"])["revised_bill_available"] is False


def test_it_can_follow_the_old_bill_sent_again(vision):  # noqa: F811
    vision.reading = {"patient_due": ORIGINAL}
    neg = _deliver(_negotiation(), [_photo(p) for p in PAGES])
    assert _add(neg, 300.0).status_code == 200


def test_a_second_one_does_not_replace_the_first():
    neg = _negotiation()
    _add(neg, 300.0)
    assert _add(neg, 100.0).status_code == 409
    assert NegotiationRepository.get_negotiation(neg["id"])["settled_amount"] == 300.0


def test_it_cannot_ask_for_more_than_was_agreed():
    neg = _negotiation()
    NegotiationRepository.update_fields(neg["id"], settled_amount=200.0, status="SETTLEMENT_AGREED")
    assert _add(neg, 300.0).status_code == 409
    assert _add(neg, 200.0).status_code == 200


def test_an_empty_file_is_refused():
    assert _add(_negotiation(), 300.0, b"").status_code == 400
