"""The chase guard, and the line between "do not chase" and "do not act".

Segun's rule, 2026-12-15: "It is when there is no response that is when
the 72 hours and another 4 days reminder will be sent. But in the case
where there is response, the engine will follow up until the new bill is
received."

The engine broke the first half. STOP_FOLLOW_UP_STATUSES lists seven
endings and was the only chase guard, so a provider who replied and left
the negotiation at IN_REVIEW or COUNTER_OFFER_RECEIVED was still sent
"we have not heard from you" letters.
"""

import pytest

from engine.negotiator import (
    NO_CHASE_STATUSES,
    PROVIDER_RESPONDED_STATUSES,
    STOP_FOLLOW_UP_STATUSES,
)

# Every status reachable only by reading an inbound provider email.
REPLIED = [
    "IN_REVIEW",
    "HIPAA_AUTH_PENDING",
    "REPLY_RECEIVED",
    "COUNTER_OFFER_RECEIVED",
    "COUNTER_OFFER_SENT",
    "DISPUTE_ESCALATION",
    "PROVIDER_NO_ERROR",
    "FINANCIAL_ASSISTANCE_REQUIRED",
    "ITEMIZED_BILL_RECEIVED",
]


@pytest.mark.parametrize("status", REPLIED)
def test_a_provider_who_replied_is_never_chased(status):
    assert status in NO_CHASE_STATUSES, (
        f"{status} is only reachable from an inbound reply, so a follow-up "
        "would ask a hospital why it has not answered an email it answered."
    )


@pytest.mark.parametrize("status", ["DISPATCHED"])
def test_silence_is_still_chased(status):
    """The whole point of the cadence. Over-tightening the guard here
    would stop every follow-up the product has."""
    assert status not in NO_CHASE_STATUSES


def test_the_two_sets_stay_distinct():
    """The rebuttal and the autopilot settlement fire BECAUSE the provider
    wrote back, so they test STOP_FOLLOW_UP_STATUSES and must not see the
    replied statuses. Folding them into one set ends the back-and-forth
    after a single exchange."""
    for status in ("IN_REVIEW", "COUNTER_OFFER_RECEIVED", "DISPUTE_ESCALATION"):
        assert status not in STOP_FOLLOW_UP_STATUSES


def test_no_chase_is_the_union_and_loses_nothing():
    assert STOP_FOLLOW_UP_STATUSES <= NO_CHASE_STATUSES
    assert PROVIDER_RESPONDED_STATUSES <= NO_CHASE_STATUSES


def test_it_matches_the_web_apps_list():
    """Both halves answer the same question. A drift is invisible until a
    hospital is chased for not replying."""
    import pathlib
    import re

    web = pathlib.Path(__file__).resolve().parents[3] / "src" / "lib" / "negotiationStatus.ts"
    block = re.search(
        r"const PROVIDER_RESPONDED: Record<AutomationNegotiationStatus, boolean> = \{(.*?)\n\};",
        web.read_text(encoding="utf-8"),
        re.S,
    )
    assert block, "PROVIDER_RESPONDED moved; this test needs updating with it"
    true_statuses = set(re.findall(r"^\s*(\w+): true,", block.group(1), re.M))
    assert true_statuses == PROVIDER_RESPONDED_STATUSES


# --- the endpoint itself --------------------------------------------------
#
# The set being right is necessary and not sufficient: cadence_tick is the
# one door every caller goes through, so the guard belongs there and not
# only in the loop that happens to call it.

import asyncio

from database import NegotiationRepository


def _make(**overrides):
    audit = {
        "provider_name": "QA Test Medical Center",
        "patient_name": "Jordan Q. Testcase",
        "account_number": "ACC-CHASE-1",
        "total_billed": 4766.0,
        "patient_due": 3400.0,
        "issues": [{"confidence": "high", "description": "Duplicate line"}],
        "settlement_options": {"aggressive_offer": 363.0, "fair_market_offer": 484.0},
    }
    return NegotiationRepository.create_negotiation(
        provider_name="QA Test Medical Center",
        patient_name="Jordan Q. Testcase",
        account_number="ACC-CHASE-1",
        total_billed=4766.0,
        patient_due=3400.0,
        initial_offer=363.0,
        audit_result=audit,
        initial_letter="# Formal dispute\n\nTest letter.",
        hipaa_auth_text="Test authorisation.",
        hospital_email="delivered+qa-hospital@resend.dev",
        **overrides,
    )


def _tick(negotiation_id):
    import server

    return asyncio.run(server.cadence_tick(negotiation_id))


@pytest.mark.parametrize("status", ["IN_REVIEW", "COUNTER_OFFER_RECEIVED", "DISPUTE_ESCALATION"])
def test_the_tick_endpoint_refuses_to_chase_an_answered_negotiation(status):
    neg = _make(auto_pilot_enabled=1)
    NegotiationRepository.update_fields(neg["id"], status=status)

    result = _tick(neg["id"])

    assert result["status"] == "responded"
    after = NegotiationRepository.get_negotiation(neg["id"])
    assert after["cadence_step"] in (0, None), "nothing may have been sent"


def test_it_says_responded_rather_than_closed():
    """Distinguishable in a log. "closed" means the negotiation is over;
    this one is still running and simply is not owed a chase."""
    neg = _make(auto_pilot_enabled=1)
    NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW")

    assert _tick(neg["id"])["status"] == "responded"

    NegotiationRepository.update_fields(neg["id"], status="CLOSED_NO_RESPONSE")
    assert _tick(neg["id"])["status"] == "closed"


# --- the disputed ending --------------------------------------------------
#
# "If the provider response is not positive ... and if it continues like
# that, back and forth, that is when manual case closing comes in through
# the admin" (2026-12-15). Until this endpoint existed the only close
# wrote CLOSED_NO_RESPONSE and a "Provider Non-Response" entry into the
# case record -- the record the customer downloads and may hand to a
# regulator.


def _close_disputed(negotiation_id, reason=None):
    import server
    from server import CloseCaseRequest

    return asyncio.run(
        server.admin_close_provider_disputed(negotiation_id, CloseCaseRequest(reason=reason))
    )


def test_a_disputed_close_is_not_recorded_as_silence():
    neg = _make()
    NegotiationRepository.update_fields(neg["id"], status="PROVIDER_NO_ERROR")

    _close_disputed(neg["id"], "Provider will not move.")

    closed = NegotiationRepository.get_negotiation(neg["id"])
    assert closed["status"] == "CLOSED_PROVIDER_DISPUTED"
    assert closed["status"] != "CLOSED_NO_RESPONSE"
    assert "Provider will not move." in (closed["closed_reason"] or "")

    record = [m for m in closed["messages"] if "Case Closed" in (m.get("subject") or "")]
    assert record, "the closure has to appear in the case record"
    assert "Non-Response" not in record[-1]["subject"], (
        "the record is what the customer downloads; it must not say nobody "
        "replied when the reply is in the same file"
    )


def test_it_refuses_a_provider_that_never_spoke():
    """The mirror of the other close's guard. Without it an admin can tell
    a customer their provider refused a dispute it never saw."""
    from fastapi import HTTPException

    neg = _make()
    assert NegotiationRepository.get_negotiation(neg["id"])["status"] == "DISPATCHED"

    with pytest.raises(HTTPException) as err:
        _close_disputed(neg["id"])
    assert err.value.status_code == 409

    assert NegotiationRepository.get_negotiation(neg["id"])["status"] == "DISPATCHED"


def test_the_ending_stops_the_chase():
    neg = _make(auto_pilot_enabled=1)
    NegotiationRepository.update_fields(neg["id"], status="PROVIDER_NO_ERROR")
    _close_disputed(neg["id"])

    assert _tick(neg["id"])["status"] == "closed"


def test_close_case_refuses_an_ending_it_does_not_know():
    neg = _make()
    with pytest.raises(ValueError):
        NegotiationRepository.close_case(neg["id"], "reason", status="COMPLETED")
