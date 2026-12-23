"""A provider who sends the corrected statement is thanked for it.

Reported 2026-12-23: "The acknowledgement letters are not sent after the
new bill is received from the provider."

The silence had a particular shape. `analyze_hospital_response` returns
the moment a message is recognised as the revised bill:

    if is_revised_bill:
        updated = await process_revised_bill(...)
        return {...}

and the block that answers a provider's reply sits a hundred and sixty
lines further down. So the one message we had spent a fortnight asking
for was the one message that drew no answer at all.

Three things made it worse than an ordinary omission:

  - Since #107 the provider who promised the statement was told we
    would expect it by a date. They sent it. Nothing came back.
  - The failure path already wrote back. request_bill_correction tells
    a billing office its statement does not show the agreed figure, so
    getting it wrong got a letter and getting it right got silence.
  - It is the last thing that happens on the thread. Whatever a billing
    office thinks of us afterwards, that silence is the final word.

The early return is still right: the promise acknowledgement says "we
will expect it", which is the wrong sentence once it has arrived. What
was missing was a letter of its own.
"""

from unittest.mock import patch

import pytest

from database import NegotiationRepository
from engine.negotiator import (
    acknowledge_revised_bill,
    build_revised_bill_acknowledgement_markdown,
    receive_revised_bill,
)


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)


def _make(**overrides):
    audit = {
        "provider_name": "QA Test Medical Center",
        "patient_name": "Jordan Q. Testcase",
        "account_number": "ACC-BILL-1",
        "total_billed": 4000.0,
        "patient_due": 4000.0,
        "issues": [{"confidence": "high", "description": "Duplicate line", "disputed_amount": 500.0}],
        "settlement_options": {"aggressive_offer": 1000.0, "fair_market_offer": 1400.0},
    }
    return NegotiationRepository.create_negotiation(
        provider_name="QA Test Medical Center",
        patient_name="Jordan Q. Testcase",
        account_number="ACC-BILL-1",
        total_billed=4000.0,
        patient_due=4000.0,
        initial_offer=1000.0,
        audit_result=audit,
        initial_letter="# Formal dispute\n\nTest letter.",
        hipaa_auth_text="unexecuted template",
        hospital_email="delivered+qa-hospital@resend.dev",
        **{"auto_pilot_enabled": 1, **overrides},
    )


def _at(negotiation_id, **fields):
    NegotiationRepository.update_fields(negotiation_id, **fields)
    return NegotiationRepository.get_negotiation(negotiation_id)


def _settled(**fields):
    neg = _make()
    return _at(neg["id"], **{"status": "SETTLEMENT_AGREED", "settled_amount": 1500.0, **fields})


def _receive(neg, text="Revised statement. Balance due: $1,500.00"):
    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        return_value={"message_id": "<ack@x>"},
    ) as dispatch:
        updated = receive_revised_bill(neg, text)
    return updated, dispatch


# --- it is sent at all, which is the report ------------------------------


def test_the_corrected_statement_draws_an_answer():
    neg = _settled()
    _, dispatch = _receive(neg)
    assert dispatch.call_count == 1
    assert "Corrected statement received" in dispatch.call_args.kwargs["letter_markdown"]


def test_it_goes_back_on_the_same_thread():
    """A billing office reads one thread per account. A thank-you that
    starts a new one reads as a different matter."""
    neg = _settled()
    _, dispatch = _receive(neg)
    kwargs = dispatch.call_args.kwargs
    assert kwargs["in_reply_to"] == neg["last_message_id"]
    assert neg["root_message_id"] in kwargs["references"]
    assert neg["tracking_code"] in kwargs["subject"]


def test_it_is_sent_when_no_fee_is_due_as_well():
    """The fee is the client's side of this. Whether we charge them
    decides nothing about what the provider is owed."""
    neg = _settled(settled_amount=4000.0)
    updated, dispatch = _receive(neg)
    assert updated["status"] == "COMPLETED"
    assert dispatch.call_count == 1


def test_the_bill_is_stored_even_if_the_thanks_cannot_be_sent():
    """The statement is the thing. A courtesy that fails must not cost
    the record of the bill, or the caller will believe the mail was
    never ingested and ingest it again."""
    neg = _settled()
    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        side_effect=RuntimeError("smtp down"),
    ):
        updated = receive_revised_bill(neg, "Revised statement. Balance due: $1,500.00")
    assert updated["status"] == "AWAITING_COMPLETION_FEE"
    assert updated["revised_bill_markdown"] is None or "Revised statement" in (
        updated["revised_bill_markdown"] or ""
    )
    assert NegotiationRepository.get_negotiation(neg["id"])["revised_bill_received_at"]


# --- it is sent once -----------------------------------------------------


def test_a_statement_sent_twice_is_thanked_once():
    """A redelivered message, or a billing office that sends the
    statement again, must not start a correspondence loop."""
    neg = _settled()
    _receive(neg)
    again = NegotiationRepository.get_negotiation(neg["id"])
    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        return_value={"message_id": "<ack2@x>"},
    ) as dispatch:
        assert acknowledge_revised_bill(again, 1500.0) is False
    dispatch.assert_not_called()


def test_the_time_it_was_sent_is_recorded():
    neg = _settled()
    _receive(neg)
    assert NegotiationRepository.get_negotiation(neg["id"])["revised_bill_acknowledged_at"]


def test_autopilot_off_means_a_person_is_writing():
    """Not a courtesy worth sending beside whatever they are typing."""
    neg = _settled(auto_pilot_enabled=0)
    _, dispatch = _receive(neg)
    dispatch.assert_not_called()


def test_nothing_is_sent_to_a_provider_we_have_no_address_for():
    neg = _settled(hospital_email="")
    _, dispatch = _receive(neg)
    dispatch.assert_not_called()


# --- what it says --------------------------------------------------------


def test_it_confirms_the_agreed_figure():
    neg = _settled()
    body = build_revised_bill_acknowledgement_markdown(neg, 1500.0)
    assert "$1,500.00" in body
    assert "ACC-BILL-1" in body
    assert neg["tracking_code"] in body


def test_it_asks_for_nothing_new():
    """The settlement is conceded and the statement has arrived.
    Re-opening any of it invites a billing office to reconsider -- the
    same care build_promise_acknowledgement_markdown takes."""
    body = build_revised_bill_acknowledgement_markdown(_settled(), 1500.0).lower()
    for ask in (
        "please send",
        "please provide",
        "we require",
        "within fourteen",
        "we dispute",
        "itemized statement showing",
    ):
        assert ask not in body, ask


def test_it_does_not_chase_the_thing_it_is_thanking_them_for():
    """The chase's and the promise acknowledgement's own sentences. One
    of them in this letter would read as a system that did not notice
    the statement it is holding."""
    body = build_revised_bill_acknowledgement_markdown(_settled(), 1500.0).lower()
    for wrong in (
        "we will expect",
        "days have now passed",
        "we have not heard from you",
        "that statement has not reached us",
        "non-response",
    ):
        assert wrong not in body, wrong


def test_it_keeps_the_collection_hold_in_place():
    """The one thing it does ask, and it is protective rather than new:
    a settled balance can still be reported by a process nobody told."""
    body = build_revised_bill_acknowledgement_markdown(_settled(), 1500.0).lower()
    assert "collection activity" in body
    assert "credit reporting" in body


def test_it_never_mentions_the_fee_we_charge_our_own_client():
    """What the client pays us is not the provider's business, and a
    figure beside the settlement in the same letter invites them to add
    the two together."""
    body = build_revised_bill_acknowledgement_markdown(_settled(), 1500.0).lower()
    for ours in ("completion fee", "our fee", "savings", "you saved"):
        assert ours not in body, ours
