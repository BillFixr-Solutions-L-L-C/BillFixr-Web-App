"""The AUTOPILOT_HOLD_FOR_REVIEW path, and getting back out of it.

Written after a production end-to-end run on 2026-11-06. A hospital
accepted $363 against a $3,400 balance -- the best outcome the product
can produce -- and the case stopped dead. The classifier had it right
(OFFER_ACCEPTED, is_great_deal, new_status HOSPITAL_ACCEPTED) and then
the hold wrote `status = HELD_FOR_REVIEW` and nothing else, so:

  * settled_amount was never recorded, so no completion fee was ever
    calculated and BillFixr could not bill the fee on a case it won;
  * no revised bill was requested, so the client never got the document
    proving the reduction;
  * the agreed figure was gone, so even a person could not finish the
    settlement -- there was nothing recording what had been agreed.

Meanwhile the web app had moved the case to `response_received` and
emailed the customer "Your provider responded". True, and the case was
finished. These tests exist so that cannot come back.
"""

import pytest

from database import NegotiationRepository
from engine.negotiator import (
    STOP_FOLLOW_UP_STATUSES,
    approve_held_settlement,
    hold_for_review,
    review_blockers,
)


DEFAULT_ISSUES = [
    {"confidence": "high", "description": "The same service appears more than once"},
    {"confidence": "needs_review", "description": "CPT 99285 looks over-coded"},
]


def make_negotiation(issues=None, **overrides):
    """A negotiation shaped like the one the 2026-11-06 production run produced."""
    audit = {
        "provider_name": "QA Test Medical Center",
        "patient_name": "Jordan Q. Testcase",
        "account_number": "ACC-REVIEW-1",
        "total_billed": 4766.0,
        "patient_due": 3400.0,
        "issues": DEFAULT_ISSUES if issues is None else issues,
        "settlement_options": {"aggressive_offer": 363.0, "fair_market_offer": 484.0},
    }
    return NegotiationRepository.create_negotiation(
        provider_name="QA Test Medical Center",
        patient_name="Jordan Q. Testcase",
        account_number="ACC-REVIEW-1",
        total_billed=4766.0,
        patient_due=3400.0,
        initial_offer=363.0,
        audit_result=audit,
        initial_letter="# Formal dispute\n\nTest letter.",
        hipaa_auth_text="Test authorisation.",
        hospital_email="delivered+qa-hospital@resend.dev",
        **overrides,
    )


def test_review_blockers_names_only_the_findings_below_high():
    neg = make_negotiation()
    assert review_blockers(neg) == ["CPT 99285 looks over-coded"]


def test_review_blockers_is_empty_when_every_finding_is_high():
    neg = make_negotiation(issues=[{"confidence": "high", "description": "Duplicate line"}])
    assert review_blockers(neg) == []


def test_hold_keeps_the_figure_the_hospital_agreed_to():
    # The regression this file exists for: before pending_settlement_amount
    # the hold stored the status alone and the agreed amount was lost.
    neg = make_negotiation()

    hold_for_review(neg["id"], neg, pending_settlement=363.0)

    held = NegotiationRepository.get_negotiation(neg["id"])
    assert held["status"] == "HELD_FOR_REVIEW"
    assert held["pending_settlement_amount"] == 363.0
    assert held["held_for_review_at"]
    assert "CPT 99285" in held["held_for_review_reason"]


def test_hold_says_why_even_with_no_settlement_pending():
    # The rejected-dispute path holds a rebuttal, not a settlement. It
    # still has to record a reason, or the case is parked with no
    # explanation anywhere.
    neg = make_negotiation()

    hold_for_review(neg["id"], neg)

    held = NegotiationRepository.get_negotiation(neg["id"])
    assert held["status"] == "HELD_FOR_REVIEW"
    assert held["pending_settlement_amount"] is None
    assert held["held_for_review_reason"]


def test_hold_tells_the_client_what_is_happening():
    neg = make_negotiation()

    hold_for_review(neg["id"], neg, pending_settlement=363.0)

    held = NegotiationRepository.get_negotiation(neg["id"])
    notices = [m for m in held["messages"] if m["direction"] == "SYSTEM"]
    assert notices, "a client waiting on a settlement should be told it is being checked"
    assert "$363.00" in notices[-1]["content_markdown"]


def test_approving_the_hold_settles_at_the_held_figure():
    # conftest sets TESTING=1, so the dispatcher records the send without
    # touching SMTP or Resend. Asserting on the stored message rather than
    # on a stubbed call checks what the case will actually show.
    neg = make_negotiation()
    hold_for_review(neg["id"], neg, pending_settlement=363.0)

    approve_held_settlement(NegotiationRepository.get_negotiation(neg["id"]))

    done = NegotiationRepository.get_negotiation(neg["id"])
    assert done["status"] == "SETTLEMENT_AGREED"
    # The figure the hospital agreed to, not one the caller chose.
    assert done["settled_amount"] == 363.0
    assert done["current_offer"] == 363.0
    # Cleared, so approving twice cannot send a second acceptance.
    assert done["pending_settlement_amount"] is None

    outbound = [m for m in done["messages"] if m["direction"] == "OUTBOUND"]
    acceptance = outbound[-1]
    assert "$363.00" in acceptance["content_markdown"]
    assert "revised itemized bill" in acceptance["content_markdown"]


def test_approving_twice_is_refused_rather_than_sending_again():
    neg = make_negotiation()
    hold_for_review(neg["id"], neg, pending_settlement=363.0)
    approve_held_settlement(NegotiationRepository.get_negotiation(neg["id"]))

    with pytest.raises(ValueError, match="Nothing is held for review"):
        approve_held_settlement(NegotiationRepository.get_negotiation(neg["id"]))


def test_approving_a_hold_with_no_agreed_figure_is_refused():
    # Settling here would commit the client to a number no hospital ever
    # offered, which is worse than leaving the case parked.
    neg = make_negotiation()
    hold_for_review(neg["id"], neg)

    with pytest.raises(ValueError, match="no agreed amount"):
        approve_held_settlement(NegotiationRepository.get_negotiation(neg["id"]))


def test_approving_a_negotiation_that_is_not_held_is_refused():
    neg = make_negotiation()

    with pytest.raises(ValueError, match="Nothing is held for review"):
        approve_held_settlement(neg)


def test_review_approve_endpoint():
    from fastapi.testclient import TestClient
    from server import app

    client = TestClient(app)

    neg = make_negotiation()
    hold_for_review(neg["id"], neg, pending_settlement=363.0)

    res = client.post(f"/api/negotiations/{neg['id']}/review/approve")

    assert res.status_code == 200
    body = res.json()
    assert body["negotiation"]["status"] == "SETTLEMENT_AGREED"
    assert body["negotiation"]["settled_amount"] == 363.0

    # Nothing left to approve -> 409, not a second send.
    assert client.post(f"/api/negotiations/{neg['id']}/review/approve").status_code == 409
    assert client.post("/api/negotiations/does-not-exist/review/approve").status_code == 404


def test_the_real_reply_path_holds_and_keeps_the_figure(monkeypatch):
    """The regression in full: a hospital acceptance arriving through
    analyze_hospital_response, with the hold switched on as production has
    it. Driving the real path matters -- the tests above call
    hold_for_review() directly, so on their own they would still pass if
    the call that records the figure were deleted again.

    OPENROUTER_API_KEY is cleared so the heuristic classifier runs and the
    test does not depend on a model or the network.
    """
    import asyncio

    from engine import negotiator as negotiator_module

    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")

    neg = make_negotiation()
    service = negotiator_module.NegotiationService(api_key="")

    result = asyncio.run(
        service.analyze_hospital_response(
            negotiation_id=neg["id"],
            hospital_message_text=(
                "We accept your settlement offer in full and final satisfaction "
                "of this account. The balance has been adjusted accordingly."
            ),
            sender_email="billing@qa-test-medical.example",
            subject=f"Re: Formal Billing Dispute [{neg['tracking_code']}]",
        )
    )

    assert result["analysis"]["category"] == "OFFER_ACCEPTED"
    assert result["analysis"]["held_for_review"] is True

    held = NegotiationRepository.get_negotiation(neg["id"])
    assert held["status"] == "HELD_FOR_REVIEW"
    # The whole point: the agreed figure survives the hold.
    assert held["pending_settlement_amount"] == 363.0
    assert held["settled_amount"] is None, "nothing is settled until a reviewer approves it"

    # And a reviewer can finish it at that figure.
    approve_held_settlement(NegotiationRepository.get_negotiation(neg["id"]))
    done = NegotiationRepository.get_negotiation(neg["id"])
    assert done["status"] == "SETTLEMENT_AGREED"
    assert done["settled_amount"] == 363.0


def test_the_real_reply_path_settles_itself_when_nothing_needs_review(monkeypatch):
    """With every finding at high confidence the hold must not engage, or
    turning the flag on would stall every case rather than the risky ones.
    """
    import asyncio

    from engine import negotiator as negotiator_module

    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")

    neg = make_negotiation(issues=[{"confidence": "high", "description": "Duplicate line"}])
    service = negotiator_module.NegotiationService(api_key="")

    asyncio.run(
        service.analyze_hospital_response(
            negotiation_id=neg["id"],
            hospital_message_text="We accept your settlement offer in full and final satisfaction.",
            sender_email="billing@qa-test-medical.example",
            subject=f"Re: Formal Billing Dispute [{neg['tracking_code']}]",
        )
    )

    done = NegotiationRepository.get_negotiation(neg["id"])
    assert done["status"] == "SETTLEMENT_AGREED"
    assert done["settled_amount"] == 363.0
    assert done["pending_settlement_amount"] is None


# --- the cadence path -----------------------------------------------------
#
# The second half of the same story, found on 2026-12-01. The reply path
# above records a hold and tells someone. The 72-hour follow-up path did
# neither: cadence_tick returned {"status": "needs_review"} and wrote
# nothing, so three live negotiations sat held for 18 days with
# held_for_review_at null, no notice, and a sweep reporting
# {"followedUp": 0, "failed": 0} -- indistinguishable from "nothing due".


def _tick(negotiation_id):
    import asyncio

    import server

    return asyncio.run(server.cadence_tick(negotiation_id))


def test_a_cadence_hold_is_written_down_and_says_why(monkeypatch):
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    neg = make_negotiation(auto_pilot_enabled=1)

    result = _tick(neg["id"])

    assert result["status"] == "needs_review"
    assert result["recorded"] is True
    assert result["blockers"] == ["CPT 99285 looks over-coded"]

    held = NegotiationRepository.get_negotiation(neg["id"])
    assert held["held_for_review_at"], "the hold has to leave a trace"
    assert "CPT 99285" in held["held_for_review_reason"]


def test_a_cadence_hold_leaves_the_case_releasable(monkeypatch):
    """It must not borrow HELD_FOR_REVIEW from the reply path.

    That status is in STOP_FOLLOW_UP_STATUSES and approve_held_settlement()
    refuses a hold carrying no agreed figure -- which a cadence hold never
    has. Writing it here would park the case permanently.
    """
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    neg = make_negotiation(auto_pilot_enabled=1)

    _tick(neg["id"])

    held = NegotiationRepository.get_negotiation(neg["id"])
    assert held["status"] not in STOP_FOLLOW_UP_STATUSES
    assert held["cadence_step"] in (0, None), "nothing was sent"


def test_a_standing_hold_is_reported_once_not_every_minute(monkeypatch):
    """The autopilot loop calls this every 60 seconds. Only the first call
    may ring the bell, or a case held for a week sends 10,000 notices."""
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    neg = make_negotiation(auto_pilot_enabled=1)

    first = _tick(neg["id"])
    second = _tick(neg["id"])

    assert first["recorded"] is True
    assert second["recorded"] is False
    assert second["status"] == "needs_review"
    # The reason still reaches the caller, so a later sweep can still say
    # which finding is holding the case.
    assert second["blockers"] == first["blockers"]


def test_nothing_is_held_when_every_finding_is_high(monkeypatch):
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    neg = make_negotiation(
        issues=[{"confidence": "high", "description": "Duplicate line"}],
        auto_pilot_enabled=1,
    )

    result = _tick(neg["id"])

    assert result["status"] != "needs_review"
    held = NegotiationRepository.get_negotiation(neg["id"])
    assert held["held_for_review_at"] is None


# --- the two flags are independent ---------------------------------------
#
# They used to be one switch, so "only high-confidence claims go in a
# letter" and "a case may not move without a person" could not be answered
# separately. Asked for on 2026-12-01, after Mark's answer to the FQHC
# question -- "research it, but still include it" -- turned out to mean
# changing the letter without necessarily changing the freeze.


def test_the_letter_filter_defaults_to_the_old_single_switch(monkeypatch):
    """A deploy that sets only AUTOPILOT_HOLD_FOR_REVIEW must behave exactly
    as it did before the split, or this change alters production silently."""
    from engine.audit_engine import findings_for_letter

    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    monkeypatch.delenv("LETTER_HIGH_CONFIDENCE_ONLY", raising=False)

    kept = findings_for_letter(DEFAULT_ISSUES)
    assert [i["confidence"] for i in kept] == ["high"]


def test_every_finding_can_go_in_the_letter_while_the_freeze_stays_on(monkeypatch):
    """Mark's answer: include everything. That must not also mean cases
    start moving without review."""
    from engine.audit_engine import findings_for_letter
    from engine.negotiator import autopilot_blocked

    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    monkeypatch.setenv("LETTER_HIGH_CONFIDENCE_ONLY", "0")

    assert len(findings_for_letter(DEFAULT_ISSUES)) == 2
    assert autopilot_blocked(make_negotiation()) is True


def test_cases_can_move_while_the_letter_stays_high_confidence_only(monkeypatch):
    """And the other way round, which is the combination the split exists
    for: stop freezing cases without putting unverified claims in writing."""
    from engine.audit_engine import findings_for_letter
    from engine.negotiator import autopilot_blocked

    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")
    monkeypatch.setenv("LETTER_HIGH_CONFIDENCE_ONLY", "1")

    assert [i["confidence"] for i in findings_for_letter(DEFAULT_ISSUES)] == ["high"]
    assert autopilot_blocked(make_negotiation()) is False


def test_the_flags_are_read_per_call_not_bound_at_import(monkeypatch):
    """The failure this codebase has now had five times: a value captured at
    import means the dashboard setting does nothing until a redeploy."""
    from engine.audit_engine import autopilot_holds_for_review

    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")
    assert autopilot_holds_for_review() is False
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    assert autopilot_holds_for_review() is True


# --- the chase schedule ---------------------------------------------------
#
# 72 hours, then four days, then the case is completed for non-response.
# It was 72 hours repeated three times (2026-12-03). This half has to agree
# with src/lib/followUpCadence.ts, which decides the same question for the
# cron that drives the engine from outside; a drift between them chases a
# provider twice in a day.


def test_the_schedule_is_seventy_two_hours_then_four_days(monkeypatch):
    import server

    monkeypatch.delenv("CADENCE_HOURS_SCHEDULE", raising=False)
    assert server._cadence_schedule() == [72, 96]
    assert server.max_follow_ups() == 2
    assert server._gap_seconds_after(0) == 72 * 3600
    assert server._gap_seconds_after(1) == 96 * 3600


def test_the_second_chase_waits_four_days_not_three(monkeypatch):
    """The regression a single gap would bring back."""
    import server
    from datetime import datetime, timedelta, timezone

    monkeypatch.delenv("CADENCE_HOURS_SCHEDULE", raising=False)

    def neg(hours_ago, step):
        sent = (datetime.now(timezone.utc) - timedelta(hours=hours_ago)).isoformat()
        return {"cadence_step": step, "messages": [{"direction": "OUTBOUND", "created_at": sent}]}

    assert server._cadence_due(neg(73, 0)) is True, "first chase is owed at 72 hours"
    assert server._cadence_due(neg(73, 1)) is False, "the second waits four days"
    assert server._cadence_due(neg(97, 1)) is True


def test_no_third_chase(monkeypatch):
    import server
    from datetime import datetime, timedelta, timezone

    monkeypatch.delenv("CADENCE_HOURS_SCHEDULE", raising=False)
    sent = (datetime.now(timezone.utc) - timedelta(days=30)).isoformat()
    neg = {"cadence_step": 2, "messages": [{"direction": "OUTBOUND", "created_at": sent}]}
    assert server._cadence_due(neg) is False


def test_an_unreadable_schedule_override_does_not_stop_every_follow_up(monkeypatch):
    """A typo in the env must fall back, not silently end all chasing."""
    import server

    monkeypatch.setenv("CADENCE_HOURS_SCHEDULE", "not,hours")
    assert server._cadence_schedule() == [72, 96]


def test_the_letter_never_calls_itself_third_and_final_on_a_two_step_schedule():
    import server

    assert server._ordinal(1, 2) == "first"
    assert server._ordinal(2, 2) == "second and final"
    assert server._ordinal(1, 3) == "first"
