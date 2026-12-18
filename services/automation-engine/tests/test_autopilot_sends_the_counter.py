"""The middle of the multi-round playbook, which nothing used to act on.

ACCEPT and HOLD_FOR_HUMAN_APPROVAL were wired up, and a flat rejection
got a rebuttal. COUNTER_MIDPOINT -- a hospital that answers with a figure
that is simply too high, which is the ordinary case -- computed a
suggested offer, wrote it into the analysis, and stopped. The negotiation
went no further until an admin opened the screen and pressed Counter.

Asked for on 2026-12-15: "the engine will continue to prove its point"
until the revised bill arrives.
"""

import asyncio
from unittest.mock import patch

import pytest

from database import NegotiationRepository
from engine import negotiator as negotiator_module


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    """Heuristic classifier, no model and no network."""
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")


HIGH_CONFIDENCE = [{"confidence": "high", "description": "Duplicate line", "disputed_amount": 500.0}]


def make_negotiation(issues=None, **overrides):
    audit = {
        "provider_name": "QA Test Medical Center",
        "patient_name": "Jordan Q. Testcase",
        "account_number": "ACC-COUNTER-1",
        "total_billed": 4000.0,
        "patient_due": 4000.0,
        "issues": HIGH_CONFIDENCE if issues is None else issues,
        "settlement_options": {"aggressive_offer": 1000.0, "fair_market_offer": 1400.0},
    }
    return NegotiationRepository.create_negotiation(
        provider_name="QA Test Medical Center",
        patient_name="Jordan Q. Testcase",
        account_number="ACC-COUNTER-1",
        total_billed=4000.0,
        patient_due=4000.0,
        initial_offer=1000.0,
        audit_result=audit,
        initial_letter="# Formal dispute\n\nTest letter.",
        hipaa_auth_text="Test authorisation.",
        hospital_email="delivered+qa-hospital@resend.dev",
        **{"auto_pilot_enabled": 1, **overrides},
    )


def reply(neg, text):
    service = negotiator_module.NegotiationService(api_key="")
    return asyncio.run(
        service.analyze_hospital_response(
            negotiation_id=neg["id"],
            hospital_message_text=text,
            sender_email="billing@qa-test-medical.example",
            subject=f"Re: Formal Billing Dispute [{neg['tracking_code']}]",
        )
    )


# A counter high enough to be refused by the savings floor but low enough
# to leave room to move.
TOO_HIGH = "We cannot accept your offer. We can reduce the balance to $3,000.00 as a one-time courtesy adjustment."


def test_a_counter_that_is_too_high_is_answered_rather_than_noted():
    neg = make_negotiation()
    with patch.object(negotiator_module, "send_counter_offer") as send:
        result = reply(neg, TOO_HIGH)

    policy = result["analysis"]["policy"]
    assert policy["action"] == "COUNTER_MIDPOINT", policy
    send.assert_called_once()
    _, next_offer, their_offer = send.call_args[0]
    assert next_offer == policy["suggested_next_offer"]
    assert their_offer == 3000.0


def test_the_offer_on_record_moves_with_the_letter():
    """The next round's midpoint is measured from our standing offer, so
    a letter that goes out without moving it has the engine countering
    against its own previous figure forever."""
    neg = make_negotiation()
    with patch("engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet", return_value={"message_id": "<c@x>"}):
        reply(neg, TOO_HIGH)

    after = NegotiationRepository.get_negotiation(neg["id"])
    assert after["status"] == "COUNTER_OFFER_SENT"
    assert float(after["current_offer"]) > 1000.0
    assert float(after["current_offer"]) < 3000.0


def test_the_letter_carries_the_policy_figure_and_not_a_drafted_one():
    """A free-form reply can invent an offer, and the one number in this
    letter is the one number that must not be invented."""
    neg = make_negotiation()
    body = negotiator_module.build_counter_markdown(neg, 1750.0, 3000.0)
    assert "$1,750.00" in body
    assert "$3,000.00" in body
    assert "Account #ACC-COUNTER-1" in body


def test_nothing_is_sent_when_the_savings_floor_leaves_no_room():
    """The policy returns our standing offer when there is nothing to
    give. Re-sending the figure already on the table reads to a billing
    office as a system stuck in a loop."""
    neg = make_negotiation()
    with patch.object(negotiator_module, "send_counter_offer") as send, patch.object(
        negotiator_module, "evaluate_negotiation_policy",
        return_value={"action": "COUNTER_MIDPOINT", "suggested_next_offer": 1000.0, "round": 2, "accepted_amount": None, "reason": "x"},
    ):
        result = reply(neg, TOO_HIGH)

    send.assert_not_called()
    assert result["analysis"]["counter_not_sent"]


def test_a_held_finding_stops_the_counter_going_out(monkeypatch):
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    neg = make_negotiation(issues=[{"confidence": "low", "description": "CPT 99285 looks over-coded"}])
    with patch.object(negotiator_module, "send_counter_offer") as send:
        reply(neg, TOO_HIGH)

    send.assert_not_called()


def test_autopilot_off_means_nothing_goes_out():
    neg = make_negotiation(auto_pilot_enabled=0)
    with patch.object(negotiator_module, "send_counter_offer") as send:
        reply(neg, TOO_HIGH)
    send.assert_not_called()


# --- the round cap ----------------------------------------------------


def test_reaching_the_round_cap_is_announced_rather_than_silent(monkeypatch):
    monkeypatch.setenv("NEGOTIATION_MAX_COUNTER_ROUNDS", "1")
    neg = make_negotiation()

    with patch.object(negotiator_module, "send_counter_offer") as send:
        result = reply(neg, TOO_HIGH)

    assert result["analysis"]["policy"]["action"] == "ESCALATE_SUPERVISORY"
    # An escalation is a person's decision, not a letter.
    send.assert_not_called()

    after = NegotiationRepository.get_negotiation(neg["id"])
    assert after["escalated_at"], "reaching the cap has to leave a trace"
    assert any(
        m.get("direction") == "SYSTEM" and "with our team" in (m.get("subject") or "").lower()
        for m in after["messages"]
    ), "and the client has to be told"


def test_the_escalation_leaves_the_case_releasable(monkeypatch):
    """It must not borrow HELD_FOR_REVIEW. That status is in
    STOP_FOLLOW_UP_STATUSES and approve_held_settlement() refuses a hold
    carrying no agreed figure -- an escalation has none, so parking it
    there would leave a case nobody could release."""
    monkeypatch.setenv("NEGOTIATION_MAX_COUNTER_ROUNDS", "1")
    neg = make_negotiation()
    with patch.object(negotiator_module, "send_counter_offer"):
        reply(neg, TOO_HIGH)

    after = NegotiationRepository.get_negotiation(neg["id"])
    assert after["status"] not in negotiator_module.STOP_FOLLOW_UP_STATUSES


def test_the_client_is_told_once_not_on_every_later_reply(monkeypatch):
    monkeypatch.setenv("NEGOTIATION_MAX_COUNTER_ROUNDS", "1")
    neg = make_negotiation()
    with patch.object(negotiator_module, "send_counter_offer"):
        reply(neg, TOO_HIGH)
        reply(NegotiationRepository.get_negotiation(neg["id"]), TOO_HIGH)

    after = NegotiationRepository.get_negotiation(neg["id"])
    notices = [
        m for m in after["messages"]
        if m.get("direction") == "SYSTEM" and "with our team" in (m.get("subject") or "").lower()
    ]
    assert len(notices) == 1, f"escalation announced {len(notices)} times"


def test_an_escalation_is_never_sent_even_with_room_to_move():
    """Pins the action check rather than the no-movement guard.

    The policy sets suggested_next_offer to our standing offer when it
    escalates, so a bug that sent escalations too would still be stopped
    by the guard above -- and the test would pass while the intent was
    broken. This forces the opposite: a figure with room in it, and an
    action that must still produce no letter. Reaching the round cap is a
    person's decision, not another email to a hospital.
    """
    neg = make_negotiation()
    with patch.object(negotiator_module, "send_counter_offer") as send, patch.object(
        negotiator_module,
        "evaluate_negotiation_policy",
        return_value={
            "action": "ESCALATE_SUPERVISORY",
            "suggested_next_offer": 2500.0,
            "round": 3,
            "accepted_amount": None,
            "reason": "cap reached",
        },
    ):
        reply(neg, TOO_HIGH)

    send.assert_not_called()
    assert NegotiationRepository.get_negotiation(neg["id"])["escalated_at"]
