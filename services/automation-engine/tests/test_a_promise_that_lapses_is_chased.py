"""A reply is not an answer.

PR #78 made "has the provider ever written back?" the chase guard, which
is right for the "we have not heard from you" letter and wrong as a
permanent exemption: a hospital that answered "this is under review, we
will come back to you" and then never did was chased by nothing, by any
caller, forever. So was one that agreed a settlement and never issued the
corrected bill -- which also stalls the completion fee, because that is
only raised when the revised bill arrives.

Asked for on 2026-12-18:

  "if they reply and say they will follow up and they don't, then it
   triggers the follow up ... if they accept then we move on till we
   receive the new bill ... if at any point the hospital rejects, no
   matter all this new flow, then we manually cancel and go with that
   cancel flow"

That last clause is the reason several tests below assert on what the
engine does NOT write: the manual cancel must survive every state this
flow can reach.
"""

import asyncio
import pathlib
import re
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest

import server
from database import NegotiationRepository
from engine import negotiator as negotiator_module
from engine.negotiator import (
    NO_CHASE_STATUSES,
    PROMISE_CHASE_STATUSES,
    PROMISED_REPLY_STATUSES,
    PROMISED_REVISED_BILL_STATUSES,
    PROVIDER_RESPONDED_STATUSES,
    STOP_FOLLOW_UP_STATUSES,
    promise_kind,
    promise_window_days,
)


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")
    for name in ("PROMISED_REPLY_DAYS", "PROMISED_REVISED_BILL_DAYS", "MAX_PROMISE_CHASES"):
        monkeypatch.delenv(name, raising=False)


# --- what is owed, and when ----------------------------------------------


def test_the_defaults_are_the_agreed_windows():
    """Seven days on a reply, fourteen on an agreed revised bill."""
    assert promise_window_days("IN_REVIEW") == 7
    assert promise_window_days("SETTLEMENT_AGREED") == 14


def test_a_reply_that_promises_nothing_concrete_still_owes_us_one():
    for status in ("IN_REVIEW", "REPLY_RECEIVED", "COUNTER_OFFER_SENT", "PROVIDER_NO_ERROR"):
        assert promise_kind(status) == "reply", status


def test_an_agreed_settlement_owes_us_the_bill():
    for status in ("HOSPITAL_ACCEPTED", "SETTLEMENT_AGREED"):
        assert promise_kind(status) == "revised_bill", status


def test_nothing_is_chased_while_the_ball_is_in_our_court():
    """Autopilot acts on both of these. Chasing here would be chasing a
    hospital for our own inaction."""
    for status in ("COUNTER_OFFER_RECEIVED", "ITEMIZED_BILL_RECEIVED"):
        assert promise_kind(status) is None, status


def test_a_finished_case_is_never_chased():
    for status in ("COMPLETED", "AWAITING_COMPLETION_FEE", "CLOSED_NO_RESPONSE", "CLOSED_PROVIDER_DISPUTED"):
        assert promise_kind(status) is None, status


def test_a_case_held_at_billfixr_is_not_the_providers_fault():
    assert promise_kind("HELD_FOR_REVIEW") is None
    assert promise_kind("FINANCIAL_ASSISTANCE_REQUIRED") is None


def test_every_chaseable_status_is_one_the_provider_reached_by_replying():
    """The whole point. If a status in here were NOT a provider-responded
    one, the ordinary cadence would already cover it and these two halves
    would both be sending."""
    assert PROMISE_CHASE_STATUSES <= PROVIDER_RESPONDED_STATUSES
    assert PROMISE_CHASE_STATUSES <= NO_CHASE_STATUSES


def test_the_windows_are_tunable_but_refuse_nonsense(monkeypatch):
    monkeypatch.setenv("PROMISED_REPLY_DAYS", "3")
    assert promise_window_days("IN_REVIEW") == 3
    # Zero would mean "chase instantly, forever".
    monkeypatch.setenv("PROMISED_REPLY_DAYS", "0")
    assert promise_window_days("IN_REVIEW") == 7
    monkeypatch.setenv("PROMISED_REPLY_DAYS", "soon")
    assert promise_window_days("IN_REVIEW") == 7


def test_it_matches_the_web_apps_lists():
    """The cron decides the same question from the other side. A drift
    means a hospital chased on two different clocks, or on none."""
    web = pathlib.Path(__file__).resolve().parents[3] / "src" / "lib" / "followUpCadence.ts"
    text = web.read_text(encoding="utf-8")

    reply_block = re.search(r"const PROMISED_REPLY_STATUSES = new Set\(\[(.*?)\]\);", text, re.S)
    bill_block = re.search(r"const PROMISED_REVISED_BILL_STATUSES = new Set\(\[(.*?)\]\);", text, re.S)
    assert reply_block and bill_block, "the web sets moved; update this test with them"
    assert set(re.findall(r'"(\w+)"', reply_block.group(1))) == PROMISED_REPLY_STATUSES
    assert set(re.findall(r'"(\w+)"', bill_block.group(1))) == PROMISED_REVISED_BILL_STATUSES

    schedule = (web.parent / "followUpSchedule.ts").read_text(encoding="utf-8")
    assert "export const PROMISED_REPLY_DAYS = 7;" in schedule
    assert "export const PROMISED_REVISED_BILL_DAYS = 14;" in schedule


# --- the clock ------------------------------------------------------------


def _thread(days_ago_inbound, days_ago_outbound=None):
    now = datetime.now(timezone.utc)
    messages = [
        {"direction": "INBOUND", "created_at": (now - timedelta(days=days_ago_inbound)).isoformat()}
    ]
    if days_ago_outbound is not None:
        messages.append(
            {"direction": "OUTBOUND", "created_at": (now - timedelta(days=days_ago_outbound)).isoformat()}
        )
    return messages


def test_a_fresh_reply_is_left_alone():
    neg = {"status": "IN_REVIEW", "promise_chase_step": 0, "messages": _thread(2)}
    assert server._promise_chase_due(neg) is False


def test_a_lapsed_reply_is_due():
    neg = {"status": "IN_REVIEW", "promise_chase_step": 0, "messages": _thread(8)}
    assert server._promise_chase_due(neg) is True


def test_an_agreed_bill_gets_the_longer_window():
    """Eight days is late for an answer and not yet late for a reissued
    statement, so the same thread is due on one status and not the other."""
    messages = _thread(8)
    assert server._promise_chase_due({"status": "IN_REVIEW", "promise_chase_step": 0, "messages": messages}) is True
    assert server._promise_chase_due({"status": "SETTLEMENT_AGREED", "promise_chase_step": 0, "messages": messages}) is False
    assert server._promise_chase_due({"status": "SETTLEMENT_AGREED", "promise_chase_step": 0, "messages": _thread(15)}) is True


def test_our_own_letter_restarts_their_clock():
    """Their reply was three weeks ago, but we countered yesterday. A
    hospital is not late for answering a letter it got this morning."""
    neg = {"status": "COUNTER_OFFER_SENT", "promise_chase_step": 0, "messages": _thread(21, days_ago_outbound=1)}
    assert server._promise_chase_due(neg) is False


def test_the_chases_run_out():
    neg = {"status": "IN_REVIEW", "promise_chase_step": 2, "messages": _thread(40)}
    assert server._promise_chase_due(neg) is False


def test_an_unreadable_thread_sends_nothing():
    neg = {"status": "IN_REVIEW", "promise_chase_step": 0, "messages": [{"direction": "INBOUND", "created_at": "not a date"}]}
    assert server._promise_chase_due(neg) is False


# --- the letter -----------------------------------------------------------


def _make(issues=None, **overrides):
    audit = {
        "provider_name": "QA Test Medical Center",
        "patient_name": "Jordan Q. Testcase",
        "account_number": "ACC-PROMISE-1",
        "total_billed": 4000.0,
        "patient_due": 4000.0,
        "issues": issues if issues is not None else [{"confidence": "high", "description": "Duplicate line", "disputed_amount": 500.0}],
        "settlement_options": {"aggressive_offer": 1000.0, "fair_market_offer": 1400.0},
    }
    return NegotiationRepository.create_negotiation(
        provider_name="QA Test Medical Center",
        patient_name="Jordan Q. Testcase",
        account_number="ACC-PROMISE-1",
        total_billed=4000.0,
        patient_due=4000.0,
        initial_offer=1000.0,
        audit_result=audit,
        initial_letter="# Formal dispute\n\nTest letter.",
        hipaa_auth_text="Test authorisation.",
        hospital_email="delivered+qa-hospital@resend.dev",
        **{"auto_pilot_enabled": 1, **overrides},
    )


def test_the_letter_never_accuses_a_provider_who_wrote_of_not_writing():
    """The cadence body opens "72 HOURS LAPSED / we have not received".
    Sending that to a billing office that did reply reads as a system
    that cannot see its own inbox, and spends the credibility the dispute
    letter bought."""
    neg = _make()
    for kind in ("reply", "revised_bill"):
        body = negotiator_module.build_promise_chase_markdown(neg, kind, 1, 2, "December 01, 2026", 9)
        lowered = body.lower()
        assert "we have not heard from you" not in lowered
        assert "have not received confirmation of your review" not in lowered
        assert "non-response" not in lowered


def test_the_letter_names_what_they_said_and_when():
    neg = _make()
    body = negotiator_module.build_promise_chase_markdown(neg, "reply", 1, 2, "December 01, 2026", 9)
    assert "December 01, 2026" in body
    assert "9 days" in body
    assert "ACC-PROMISE-1" in body


def test_the_bill_chase_asks_for_the_document_and_not_the_money_again():
    neg = _make()
    NegotiationRepository.update_fields(neg["id"], settled_amount=1500.0)
    fresh = NegotiationRepository.get_negotiation(neg["id"])
    body = negotiator_module.build_promise_chase_markdown(fresh, "revised_bill", 1, 2, "December 01, 2026", 16)
    assert "$1,500.00" in body
    assert "itemized statement" in body.lower()
    # The agreed figure is settled. Re-opening it here would invite a
    # billing office to reconsider a number it has already conceded.
    assert "settlement itself is not in question" in body.lower()


def test_the_final_chase_says_so():
    neg = _make()
    assert "final automatic request" in negotiator_module.build_promise_chase_markdown(neg, "reply", 2, 2, None, 9)
    assert "final automatic request" not in negotiator_module.build_promise_chase_markdown(neg, "reply", 1, 2, None, 9)


# --- the endpoint ---------------------------------------------------------


def _tick(negotiation_id):
    return asyncio.run(server.promise_chase_tick(negotiation_id))


def test_it_sends_and_counts_the_chase():
    neg = _make()
    NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW")
    with patch("engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet", return_value={"message_id": "<p@x>"}) as send:
        result = _tick(neg["id"])
    assert result["status"] == "success"
    assert result["promise_kind"] == "reply"
    assert result["step"] == 1
    send.assert_called_once()
    assert (NegotiationRepository.get_negotiation(neg["id"])["promise_chase_step"] or 0) == 1


def test_the_chase_goes_out_on_the_existing_thread():
    """A new thread is a new conversation to a billing office, and the
    dispute's own references are what tie the record together."""
    neg = _make()
    NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW")
    with patch("engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet", return_value={"message_id": "<p@x>"}) as send:
        _tick(neg["id"])
    kwargs = send.call_args.kwargs
    assert kwargs["in_reply_to"]
    assert neg["tracking_code"] in kwargs["subject"]


def test_the_status_is_left_exactly_as_it_was():
    """The manual cancel requires a provider-responded status. Moving the
    case to chase it would take that cancel away."""
    neg = _make()
    NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW")
    with patch("engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet", return_value={"message_id": "<p@x>"}):
        _tick(neg["id"])
    assert NegotiationRepository.get_negotiation(neg["id"])["status"] == "IN_REVIEW"


def test_it_refuses_a_status_that_owes_us_nothing():
    neg = _make()
    NegotiationRepository.update_fields(neg["id"], status="COUNTER_OFFER_RECEIVED")
    with patch("engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet") as send:
        result = _tick(neg["id"])
    assert result["status"] == "not_applicable"
    send.assert_not_called()


def test_a_spent_promise_stops_without_closing_the_case():
    """The one thing this flow must never do. CLOSED_NO_RESPONSE is both
    untrue here and the single ending that is not a provider-responded
    status, so writing it would make the admin's disputed close
    impossible from exactly the state where it is the right call."""
    neg = _make()
    NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW", promise_chase_step=2)
    with patch("engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet") as send:
        result = _tick(neg["id"])

    assert result["status"] == "exhausted"
    send.assert_not_called()
    after = NegotiationRepository.get_negotiation(neg["id"])
    assert after["status"] == "IN_REVIEW"
    assert after["promise_chase_exhausted_at"]
    assert after["status"] in PROVIDER_RESPONDED_STATUSES


def test_the_admin_can_still_cancel_after_the_chases_are_spent():
    """Asked for on 2026-12-18: at any point in this flow, an admin can
    cancel and take the case down the disputed-close path. Exercised end
    to end rather than asserted on the set, because the guard that
    matters is the endpoint's."""
    neg = _make()
    NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW", promise_chase_step=2)
    _tick(neg["id"])

    from server import CloseCaseRequest

    closed = asyncio.run(
        server.admin_close_provider_disputed(neg["id"], CloseCaseRequest(reason="Provider will not move."))
    )
    assert closed["closed"] is True
    assert NegotiationRepository.get_negotiation(neg["id"])["status"] == "CLOSED_PROVIDER_DISPUTED"


def test_the_exhaustion_notice_fires_once():
    neg = _make()
    NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW", promise_chase_step=2)
    _tick(neg["id"])
    first = NegotiationRepository.get_negotiation(neg["id"])["promise_chase_exhausted_at"]
    _tick(neg["id"])
    assert NegotiationRepository.get_negotiation(neg["id"])["promise_chase_exhausted_at"] == first


def test_a_finding_under_review_stops_the_letter(monkeypatch):
    """Same rule as the cadence tick: nothing goes out in the patient's
    name while a finding still needs a person."""
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    neg = _make(issues=[{"confidence": "low", "description": "Possible upcode", "disputed_amount": 500.0}])
    NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW")
    with patch("engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet") as send:
        result = _tick(neg["id"])
    assert result["status"] == "needs_review"
    send.assert_not_called()
    # The status survives the hold, so the chase resumes by itself once
    # the finding is cleared.
    assert NegotiationRepository.get_negotiation(neg["id"])["status"] == "IN_REVIEW"


def test_a_missing_negotiation_is_a_404():
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as exc:
        _tick("does-not-exist")
    assert exc.value.status_code == 404


# --- the loop that actually fires in production ---------------------------
#
# The endpoint being right is necessary and not sufficient. In production
# nothing calls it by hand: the engine's own sweep decides which of the two
# chases a case is owed, and that routing is where the original bug lived
# -- a bare `continue` on every replied status.


def test_the_sweep_chases_a_lapsed_promise():
    neg = _make()
    NegotiationRepository.update_fields(neg["id"], status="IN_REVIEW")
    stale = (datetime.now(timezone.utc) - timedelta(days=9)).isoformat()

    with patch.object(server.NegotiationRepository, "list_negotiations", return_value=[
        {"id": neg["id"], "status": "IN_REVIEW", "auto_pilot_enabled": 1}
    ]), patch.object(
        server.NegotiationRepository,
        "get_negotiation",
        return_value={
            **neg,
            "status": "IN_REVIEW",
            "promise_chase_step": 0,
            "messages": [{"direction": "INBOUND", "created_at": stale}],
        },
    ), patch.object(server, "promise_chase_tick") as tick:
        async def noop(_id):
            return {"status": "success"}

        tick.side_effect = noop
        asyncio.run(server.autopilot_pass())

    tick.assert_called_once_with(neg["id"])


def test_the_sweep_never_sends_the_silence_letter_to_a_provider_who_wrote():
    neg = _make()
    stale = (datetime.now(timezone.utc) - timedelta(days=40)).isoformat()

    with patch.object(server.NegotiationRepository, "list_negotiations", return_value=[
        {"id": neg["id"], "status": "IN_REVIEW", "auto_pilot_enabled": 1}
    ]), patch.object(
        server.NegotiationRepository,
        "get_negotiation",
        return_value={
            **neg,
            "status": "IN_REVIEW",
            "promise_chase_step": 0,
            "cadence_step": 0,
            "messages": [{"direction": "INBOUND", "created_at": stale}],
        },
    ), patch.object(server, "promise_chase_tick") as promise, patch.object(server, "cadence_tick") as cadence:
        async def noop(_id):
            return {"status": "success"}

        promise.side_effect = noop
        cadence.side_effect = noop
        asyncio.run(server.autopilot_pass())

    cadence.assert_not_called()
    promise.assert_called_once()


def test_the_sweep_leaves_a_finished_case_alone():
    neg = _make()
    stale = (datetime.now(timezone.utc) - timedelta(days=90)).isoformat()

    with patch.object(server.NegotiationRepository, "list_negotiations", return_value=[
        {"id": neg["id"], "status": "COMPLETED", "auto_pilot_enabled": 1}
    ]), patch.object(
        server.NegotiationRepository,
        "get_negotiation",
        return_value={**neg, "status": "COMPLETED", "messages": [{"direction": "INBOUND", "created_at": stale}]},
    ), patch.object(server, "promise_chase_tick") as promise, patch.object(server, "cadence_tick") as cadence:
        asyncio.run(server.autopilot_pass())

    promise.assert_not_called()
    cadence.assert_not_called()


def test_the_sweep_still_chases_silence_the_ordinary_way():
    """The original cadence must survive the new branch."""
    neg = _make()
    stale = (datetime.now(timezone.utc) - timedelta(days=5)).isoformat()

    with patch.object(server.NegotiationRepository, "list_negotiations", return_value=[
        {"id": neg["id"], "status": "DISPATCHED", "auto_pilot_enabled": 1}
    ]), patch.object(
        server.NegotiationRepository,
        "get_negotiation",
        return_value={
            **neg,
            "status": "DISPATCHED",
            "cadence_step": 0,
            "messages": [{"direction": "OUTBOUND", "created_at": stale}],
        },
    ), patch.object(server, "promise_chase_tick") as promise, patch.object(server, "cadence_tick") as cadence:
        async def noop(_id):
            return {"status": "success"}

        cadence.side_effect = noop
        asyncio.run(server.autopilot_pass())

    cadence.assert_called_once()
    promise.assert_not_called()


def test_the_window_boundary_is_inclusive():
    """Exactly seven days is late. An exclusive comparison here means the
    chase lands a day after the window the letter claims."""
    now = datetime.now(timezone.utc)
    at_seven = [{"direction": "INBOUND", "created_at": (now - timedelta(days=7, minutes=1)).isoformat()}]
    assert server._promise_chase_due({"status": "IN_REVIEW", "promise_chase_step": 0, "messages": at_seven}) is True
    just_under = [{"direction": "INBOUND", "created_at": (now - timedelta(days=6, hours=23)).isoformat()}]
    assert server._promise_chase_due({"status": "IN_REVIEW", "promise_chase_step": 0, "messages": just_under}) is False


def test_the_loops_filter_and_the_endpoints_decision_cannot_disagree():
    """PROMISE_CHASE_STATUSES is the sweep's pre-filter; promise_kind() is
    what the endpoint actually decides on. A status in one and not the
    other is either a case the sweep skips and should not, or a wasted
    round trip that always answers "not applicable" -- and nothing else in
    the suite notices, because the two disagreeing still produces no
    letter. Asserted as an identity rather than a subset for that reason."""
    from engine.negotiator import PROVIDER_RESPONDED_STATUSES as responded

    everything = responded | STOP_FOLLOW_UP_STATUSES | {"DISPATCHED"}
    assert {s for s in everything if promise_kind(s) is not None} == PROMISE_CHASE_STATUSES
