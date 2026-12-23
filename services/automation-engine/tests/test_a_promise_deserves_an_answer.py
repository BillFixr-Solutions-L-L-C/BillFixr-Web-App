"""Telling a provider we heard them.

Reported 2026-12-22, item #5: "Hospital said they'd send a new bill --
the engine didn't send the acknowledgement email."

#87 is why. Before it, a sentence promising a revised bill was mistaken
for the bill itself: the case jumped to AWAITING_COMPLETION_FEE and the
client was asked to pay for a document that did not exist. #87 stopped
that, correctly, and stopping was the entire fix. So the right thing
started happening in silence -- the provider's last sight of us is a
letter making demands, their answer to it disappears into the engine, and
the next thing they hear is a chase a fortnight later asking where the
statement is.

A billing office reading that thread cannot tell a system that is
waiting patiently from one that is broken. It is the same credibility
build_promise_chase_markdown is careful not to spend, and silence spends
it just as fast as the wrong letter does.

The guard worth keeping an eye on is the loop guard. The engine's inbox
has no auto-reply filter of any kind (engine/inbound_poller.py), so our
own acknowledgement can come straight back as an out-of-office, be read
as GENERAL_INQUIRY, and land on the status it was sent from. Once per
promise, not once per message.
"""

import asyncio
import re
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest

import server
from database import NegotiationRepository
from engine import negotiator as negotiator_module
from engine.negotiator import (
    ACKNOWLEDGE_STATUSES,
    PROMISE_CHASE_STATUSES,
    STOP_FOLLOW_UP_STATUSES,
    acknowledge_promise_if_due,
    build_promise_acknowledgement_markdown,
    promise_window_days,
)


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")
    for name in ("PROMISED_REPLY_DAYS", "PROMISED_REVISED_BILL_DAYS", "MAX_PROMISE_CHASES"):
        monkeypatch.delenv(name, raising=False)


def _make(issues=None, **overrides):
    audit = {
        "provider_name": "QA Test Medical Center",
        "patient_name": "Jordan Q. Testcase",
        "account_number": "ACC-ACK-1",
        "total_billed": 4000.0,
        "patient_due": 4000.0,
        "issues": issues if issues is not None else [
            {"confidence": "high", "description": "Duplicate line", "disputed_amount": 500.0}
        ],
        "settlement_options": {"aggressive_offer": 1000.0, "fair_market_offer": 1400.0},
    }
    return NegotiationRepository.create_negotiation(
        provider_name="QA Test Medical Center",
        patient_name="Jordan Q. Testcase",
        account_number="ACC-ACK-1",
        total_billed=4000.0,
        patient_due=4000.0,
        initial_offer=1000.0,
        audit_result=audit,
        initial_letter="# Formal dispute\n\nTest letter.",
        hipaa_auth_text="Test authorisation.",
        hospital_email="delivered+qa-hospital@resend.dev",
        **{"auto_pilot_enabled": 1, **overrides},
    )


def _at(negotiation_id, **fields):
    NegotiationRepository.update_fields(negotiation_id, **fields)
    return NegotiationRepository.get_negotiation(negotiation_id)


def _send(neg, status, letter_sent=False):
    """Runs the decision with the dispatcher stubbed. Returns (kind, mock)."""
    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        return_value={"message_id": "<ack@x>"},
    ) as dispatch:
        kind = acknowledge_promise_if_due(neg, status, letter_sent)
    return kind, dispatch


# --- which statuses are owed an answer ------------------------------------


def test_the_reported_status_is_in_the_set():
    """SETTLEMENT_AGREED is the status the report is about. It is also in
    STOP_FOLLOW_UP_STATUSES, which is what the three sending branches in
    analyze_hospital_response guard on -- so a guard copied from them
    would refuse to acknowledge the one promise that was reported."""
    assert "SETTLEMENT_AGREED" in ACKNOWLEDGE_STATUSES
    assert "SETTLEMENT_AGREED" in STOP_FOLLOW_UP_STATUSES


def test_it_answers_every_promise_the_engine_chases():
    """The acknowledgement and the chase must agree on who owes us
    something: acknowledging a promise nothing ever chases strands the
    case, and chasing one we never acknowledged is the reported bug.

    This read `PROMISE_CHASE_STATUSES - {"HIPAA_AUTH_PENDING"}` until
    2026-12-23, when that status left the chase set as well -- so the
    subtraction stopped subtracting anything and the assertion stopped
    testing its own name. It is now the identity it always meant."""
    assert ACKNOWLEDGE_STATUSES == PROMISE_CHASE_STATUSES


def test_a_provider_asking_us_for_a_document_is_not_acknowledged():
    """HIPAA_AUTH_REQUESTED is the provider asking US for something.
    "Thank you, we look forward to hearing from you" answers a request
    for a signed authorisation with a pleasantry, which reads as a
    brush-off rather than the gap it is.

    It gets a letter of its own instead, as of 2026-12-23 -- see
    tests/test_an_authorisation_request_is_answered.py. This still has to
    hold, because the two answers must not both fire on one reply."""
    assert "HIPAA_AUTH_PENDING" not in ACKNOWLEDGE_STATUSES
    neg = _make()
    kind, dispatch = _send(neg, "HIPAA_AUTH_PENDING")
    assert kind is None
    dispatch.assert_not_called()


@pytest.mark.parametrize(
    "status",
    ["COMPLETED", "AWAITING_COMPLETION_FEE", "CLOSED_NO_RESPONSE", "CLOSED_PROVIDER_DISPUTED", "SETTLED"],
)
def test_a_finished_case_is_never_acknowledged(status):
    neg = _make()
    kind, dispatch = _send(neg, status)
    assert kind is None
    dispatch.assert_not_called()


@pytest.mark.parametrize("status", ["COUNTER_OFFER_RECEIVED", "ITEMIZED_BILL_RECEIVED"])
def test_nothing_is_acknowledged_while_the_ball_is_in_our_court(status):
    """Autopilot acts on both. Thanking a provider for a counter-offer we
    are about to answer is an email the thread does not need."""
    neg = _make()
    kind, dispatch = _send(neg, status)
    assert kind is None
    dispatch.assert_not_called()


# --- the refusals ---------------------------------------------------------


def test_a_letter_already_going_out_is_the_acknowledgement():
    neg = _make()
    kind, dispatch = _send(neg, "SETTLEMENT_AGREED", letter_sent=True)
    assert kind is None
    dispatch.assert_not_called()


def test_autopilot_off_means_a_person_is_driving_the_thread():
    neg = _at(_make(auto_pilot_enabled=0)["id"], status="SETTLEMENT_AGREED")
    kind, dispatch = _send(neg, "SETTLEMENT_AGREED")
    assert kind is None
    dispatch.assert_not_called()


def test_a_finding_under_review_stops_the_courtesy_too(monkeypatch):
    """Same rule as the cadence tick and the chase: nothing goes out in
    the patient's name while a finding still needs a person."""
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    neg = _make(issues=[{"confidence": "low", "description": "Possible upcode", "disputed_amount": 500.0}])
    kind, dispatch = _send(neg, "SETTLEMENT_AGREED")
    assert kind is None
    dispatch.assert_not_called()


def test_no_billing_email_sends_nothing_and_raises_nothing():
    neg = _at(_make()["id"], hospital_email="", status="SETTLEMENT_AGREED")
    kind, dispatch = _send(neg, "SETTLEMENT_AGREED")
    assert kind is None
    dispatch.assert_not_called()


# --- the loop guard -------------------------------------------------------


def test_the_same_promise_is_acknowledged_once():
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED")
    first, dispatch = _send(neg, "SETTLEMENT_AGREED")
    assert first == "revised_bill"
    dispatch.assert_called_once()

    again = NegotiationRepository.get_negotiation(neg["id"])
    assert again["promise_ack_at"]
    assert again["promise_ack_status"] == "SETTLEMENT_AGREED"

    second, dispatch2 = _send(again, "SETTLEMENT_AGREED")
    assert second is None
    dispatch2.assert_not_called()


def test_a_new_promise_on_a_new_status_is_acknowledged_again():
    """The guard is per promise, not per case. A provider who said "under
    review" and later agreed a settlement has made two promises, and the
    second one is news."""
    neg = _at(_make()["id"], status="IN_REVIEW")
    first, _ = _send(neg, "IN_REVIEW")
    assert first == "reply"

    moved = _at(neg["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    second, dispatch = _send(moved, "SETTLEMENT_AGREED")
    assert second == "revised_bill"
    dispatch.assert_called_once()


def test_a_half_written_mark_does_not_silence_the_acknowledgement():
    """promise_ack_status without promise_ack_at is a record of nothing.
    Reading the status alone would make a stray value a permanent gag."""
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", promise_ack_status="SETTLEMENT_AGREED")
    kind, dispatch = _send(neg, "SETTLEMENT_AGREED")
    assert kind == "revised_bill"
    dispatch.assert_called_once()


# --- the letter -----------------------------------------------------------


def test_the_bill_acknowledgement_names_the_agreed_figure_and_asks_for_nothing_new():
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    body = build_promise_acknowledgement_markdown(neg, "revised_bill", "December 01, 2026", "December 22, 2026")
    assert "$1,500.00" in body
    assert "December 01, 2026" in body
    assert "December 22, 2026" in body
    assert "ACC-ACK-1" in body
    assert body.startswith("# Received, with thanks")
    # Not the chase, and not the cadence follow-up. Both of those tell a
    # provider what they have failed to do; this one is being sent
    # BECAUSE they did something. The specific strings are the chase's
    # and the cadence's own, so a future edit that reaches for either
    # body as a template fails here.
    lowered = body.lower()
    assert "72 hours lapsed" not in lowered
    assert "days have now passed" not in lowered
    assert "that statement has not reached us" not in lowered
    assert "non-response" not in lowered
    assert "fdcpa" not in lowered


def test_the_reply_acknowledgement_leaves_the_offer_standing_without_accusing_anyone():
    neg = _at(_make()["id"], status="IN_REVIEW")
    body = build_promise_acknowledgement_markdown(neg, "reply", "December 01, 2026", "December 08, 2026")
    assert "$1,000.00" in body
    assert "December 08, 2026" in body
    assert "remains open" in body
    lowered = body.lower()
    # "if we have not heard from you before then" is fine and is in
    # there: it is a forward-looking condition. What must not be is the
    # cadence's accusation that they have already failed to answer.
    assert "we have not yet received" not in lowered
    assert "have not received confirmation of your review" not in lowered
    assert "72 hours" not in lowered
    assert "non-response" not in lowered


def test_it_reads_as_an_answer_even_when_their_message_carried_no_date():
    """said_on is None whenever the thread has no readable inbound
    timestamp. The sentence has to survive that rather than printing
    "your message of None"."""
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    body = build_promise_acknowledgement_markdown(neg, "revised_bill", None, "December 22, 2026")
    assert "None" not in body
    assert "Thank you for your message." in body


# --- the date it promises -------------------------------------------------


def test_the_date_it_names_is_the_date_the_chase_will_actually_use():
    """A courtesy that sets a different clock from the one running is
    worse than none. The chase is due a window after the last activity on
    the thread in EITHER direction, and this acknowledgement is about to
    become that activity -- so the promised date must be measured from
    the acknowledgement, not from the provider's message."""
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    kind, dispatch = _send(neg, "SETTLEMENT_AGREED")
    assert kind == "revised_bill"

    body = dispatch.call_args.kwargs["letter_markdown"]
    promised = re.search(r"follow up after \*\*([A-Z][a-z]+ \d{2}, \d{4})\*\*", body)
    assert promised, body
    named = datetime.strptime(promised.group(1), "%B %d, %Y").replace(tzinfo=timezone.utc)

    window = promise_window_days("SETTLEMENT_AGREED")
    assert window == 14
    expected = datetime.now(timezone.utc) + timedelta(days=window)
    assert abs((named - expected).total_seconds()) < 86400


def test_the_clock_belongs_to_the_letter_and_not_to_their_message():
    """Today the acknowledgement goes out seconds after the reply is
    stored, so measuring the window from their message and from the
    letter give the same date and nothing can tell the two apart. That
    stops being true the moment the send is deferred -- a queue, a retry,
    a sweep -- and the obvious way to write this line is the wrong one:
    the chase is due a window after the last activity on the thread, and
    the last activity is this letter, not their message. So the promise
    is pinned here rather than left to the coincidence that holds now.
    """
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    said = (datetime.now(timezone.utc) - timedelta(days=10)).isoformat()
    # The shape the function is handed, with the provider's message
    # genuinely old. add_message always stamps created_at as now, so the
    # thread is composed here instead.
    stale = {**neg, "messages": [*(neg.get("messages") or []),
                                 {"direction": "INBOUND", "created_at": said}]}

    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        return_value={"message_id": "<ack@x>"},
    ) as dispatch:
        negotiator_module.send_promise_acknowledgement(stale, "revised_bill", "SETTLEMENT_AGREED")

    body = dispatch.call_args.kwargs["letter_markdown"]
    promised = re.search(r"follow up after \*\*([A-Z][a-z]+ \d{2}, \d{4})\*\*", body)
    assert promised, body
    named = datetime.strptime(promised.group(1), "%B %d, %Y").replace(tzinfo=timezone.utc)

    window = promise_window_days("SETTLEMENT_AGREED")
    from_letter = datetime.now(timezone.utc) + timedelta(days=window)
    from_their_message = datetime.now(timezone.utc) + timedelta(days=window - 10)
    assert abs((named - from_letter).total_seconds()) < 86400
    assert abs((named - from_their_message).total_seconds()) > 86400
    # Their date is still named -- it is what the letter is answering.
    assert datetime.fromisoformat(said).strftime("%B %d, %Y") in body


def test_acknowledging_does_not_push_the_chase_past_the_date_it_promised():
    """The acknowledgement lands on the thread seconds after the reply,
    so it moves last_thread_activity by seconds. If that ever grew into
    a real delay the chase would fire after the date the letter named."""
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    _send(neg, "SETTLEMENT_AGREED")

    after = NegotiationRepository.get_negotiation(neg["id"])
    window = promise_window_days("SETTLEMENT_AGREED")
    activity = negotiator_module.last_thread_activity(after)
    assert activity is not None
    due_at = activity + timedelta(days=window)
    assert due_at - datetime.now(timezone.utc) <= timedelta(days=window)

    # And it is genuinely due once the window has run.
    stale = (datetime.now(timezone.utc) - timedelta(days=window + 1)).isoformat()
    assert server._promise_chase_due(
        {
            "status": "SETTLEMENT_AGREED",
            "promise_chase_step": 0,
            "messages": [{"direction": "OUTBOUND", "created_at": stale}],
        }
    ) is True


# --- the record -----------------------------------------------------------


def test_the_acknowledgement_goes_out_on_the_existing_thread():
    """A new thread is a new conversation to a billing office."""
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    _, dispatch = _send(neg, "SETTLEMENT_AGREED")
    kwargs = dispatch.call_args.kwargs
    assert kwargs["in_reply_to"]
    assert neg["tracking_code"] in kwargs["subject"]
    assert kwargs["recipient_email"] == "delivered+qa-hospital@resend.dev"
    # A courtesy is not a demand packet.
    assert kwargs["include_legal_attachment"] is False


def test_the_status_is_left_exactly_as_it_was():
    """The manual disputed-close requires a provider-responded status.
    Moving the case to acknowledge it would take that cancel away."""
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    _send(neg, "SETTLEMENT_AGREED")
    assert NegotiationRepository.get_negotiation(neg["id"])["status"] == "SETTLEMENT_AGREED"


def test_it_does_not_spend_a_chase():
    """promise_chase_step is the chase's counter. Borrowing it here would
    cost the case one of its two real follow-ups."""
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    _send(neg, "SETTLEMENT_AGREED")
    after = NegotiationRepository.get_negotiation(neg["id"])
    assert (after["promise_chase_step"] or 0) == 0
    assert not after["promise_chase_last_at"]


def test_the_thread_records_what_was_sent():
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    _send(neg, "SETTLEMENT_AGREED")
    messages = NegotiationRepository.get_negotiation(neg["id"])["messages"]
    sent = [m for m in messages if (m.get("analysis") or {}).get("event") == "PROMISE_ACKNOWLEDGED"]
    assert len(sent) == 1
    assert sent[0]["direction"] == "OUTBOUND"
    assert (sent[0]["analysis"] or {})["promise_kind"] == "revised_bill"


def test_the_client_is_told_and_is_not_asked_for_money():
    """The reported case ended with a customer being asked to pay for a
    bill that did not exist. The notice about the promise must not read
    like the notice about the bill."""
    neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
    _send(neg, "SETTLEMENT_AGREED")
    notices = [
        m for m in NegotiationRepository.get_negotiation(neg["id"])["messages"]
        if m["direction"] == "SYSTEM"
    ]
    assert notices
    latest = notices[-1]
    assert "on its way" in (latest["content_markdown"] or "")
    assert "nothing to pay" in (latest["content_markdown"] or "").lower()
    assert "completion fee" not in (latest["content_markdown"] or "").lower()


# --- end to end, through the reply the engine actually reads ---------------


def _ingest(negotiation_id, text):
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    service = negotiator_module.NegotiationService(api_key="")
    service.api_key = ""
    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        return_value={"message_id": "<ack@x>"},
    ) as dispatch:
        result = asyncio.run(
            service.analyze_hospital_response(
                negotiation_id=negotiation_id,
                hospital_message_text=text,
                sender_email="billing@hospital.example",
                subject=f"RE: dispute [{neg['tracking_code']}]",
                inbound_message_id=f"<inbound-{negotiation_id}@hospital.example>",
            )
        )
    return result, dispatch


class TestTheReportedCase:
    def test_a_promised_bill_is_answered_rather_than_met_with_silence(self):
        neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
        result, dispatch = _ingest(neg["id"], "We will send the revised bill shortly.")

        assert result["analysis"]["promise_acknowledged"] == "revised_bill"
        dispatch.assert_called_once()
        body = dispatch.call_args.kwargs["letter_markdown"]
        assert "$1,500.00" in body

    def test_it_still_bills_nobody_and_moves_nothing(self):
        """#87's guarantee has to survive the courtesy."""
        neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
        result, _ = _ingest(neg["id"], "A new bill is being prepared and will follow by post.")
        after = result["negotiation"]
        assert after["status"] == "SETTLEMENT_AGREED"
        assert not after["completion_fee"]
        assert after["revised_bill_available"] is False

    def test_the_letter_names_the_date_the_provider_wrote(self):
        """Read back after the inbound is stored, not before: the record
        held by the caller predates the message being acknowledged, so
        dating the letter from it would name the previous reply."""
        neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
        _, dispatch = _ingest(neg["id"], "Your corrected statement will be issued within 10 business days.")
        today = datetime.now(timezone.utc).strftime("%B %d, %Y")
        assert f"message of {today}" in dispatch.call_args.kwargs["letter_markdown"]

    def test_a_second_nudge_from_the_provider_starts_no_correspondence_loop(self):
        neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
        _, first = _ingest(neg["id"], "We will send the revised bill shortly.")
        first.assert_called_once()
        result, second = _ingest(neg["id"], "Still being prepared, apologies for the delay.")
        second.assert_not_called()
        assert "promise_acknowledged" not in result["analysis"]

    def test_the_real_bill_is_processed_and_gets_its_own_letter(self):
        """The fix must not stop the thing it is protecting: a bill that
        has arrived gets the completion fee, not "we will expect it".

        This asserted `dispatch.assert_not_called()` until 2026-12-23,
        which was more than its own name claimed and was itself a
        reported bug -- "the acknowledgement letters are not sent after
        the new bill is received from the provider". What must not be
        sent here is the PROMISE acknowledgement; the thanks for the
        statement must. See acknowledge_revised_bill."""
        neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
        result, dispatch = _ingest(
            neg["id"],
            "Revised itemized statement\nAccount #: ACC-ACK-1\nBalance Due: $1,500.00\n",
        )
        assert result["negotiation"]["status"] == "AWAITING_COMPLETION_FEE"
        assert "promise_acknowledged" not in result["analysis"]
        assert dispatch.call_count == 1
        sent = dispatch.call_args.kwargs["letter_markdown"]
        assert "Corrected statement received" in sent
        # The promise acknowledgement's own sentence, which would now be
        # addressed to somebody who has already sent the thing.
        assert "we will expect" not in sent.lower()

    def test_a_reply_that_is_answered_with_a_counter_gets_no_thank_you_as_well(self):
        """One letter, not two. The counter already tells them we read
        theirs."""
        neg = _at(_make()["id"], status="DISPATCHED")
        result, dispatch = _ingest(neg["id"], "We cannot accept your offer. We can offer a settlement of $3,000.00.")
        assert "promise_acknowledged" not in result["analysis"]
        assert result["analysis"].get("auto_pilot_executed") is True
        # The counter itself, and nothing behind it.
        assert dispatch.call_count == 1
        assert "COURTESY" not in dispatch.call_args.kwargs["letter_markdown"].upper()
        assert "Received, with thanks" not in dispatch.call_args.kwargs["letter_markdown"]

    def test_a_failed_acknowledgement_does_not_lose_the_reply(self):
        """The message is already recorded and the status already
        applied. Raising here would tell the poller the mail was never
        ingested, and it would ingest it again."""
        neg = _at(_make()["id"], status="SETTLEMENT_AGREED", settled_amount=1500.0)
        service = negotiator_module.NegotiationService(api_key="")
        service.api_key = ""
        with patch(
            "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
            side_effect=RuntimeError("SMTP is down"),
        ):
            result = asyncio.run(
                service.analyze_hospital_response(
                    negotiation_id=neg["id"],
                    hospital_message_text="We will send the revised bill shortly.",
                    sender_email="billing@hospital.example",
                    subject="RE: dispute",
                    inbound_message_id="<boom@hospital.example>",
                )
            )
        assert result["negotiation"]["status"] == "SETTLEMENT_AGREED"
        assert "promise_acknowledged" not in result["analysis"]
        # Unmarked, so the next pass can try again rather than treating a
        # failed send as a promise already answered.
        assert not NegotiationRepository.get_negotiation(neg["id"])["promise_ack_at"]
