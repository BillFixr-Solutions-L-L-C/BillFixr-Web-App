"""Answering a provider who asks the patient for authorisation.

Gap 7 of docs/ENGINE-GAPS.md, found 2026-12-23 while fixing the missing
acknowledgement and fixed here on its own.

`HIPAA_AUTH_REQUESTED` maps to `HIPAA_AUTH_PENDING` and stopped there.
Nothing answered the provider, so the case stalled with the one thing
needed to move it being a document only the patient can give. The web app
already said as much in src/lib/negotiationStatus.ts: "a request for
something only the customer can give, so an unannounced one stalls the
case indefinitely."

What makes this one awkward, and what most of this file is about: the
obvious answer -- send the authorisation -- is the wrong one.

    $ grep -rn 'include_legal_attachment=True' services/automation-engine
    (nothing)

`generate_hipaa_authorization` builds the form at /api/negotiations/start,
`dispatch_dispute_packet` is handed it, and `include_legal_attachment` is
False at every call site, so it has never been sent to any provider on any
letter. `hipaa_auth_text` is stored on the negotiation and read back by
nothing. That is not an oversight to correct by flipping the flag: the
template prints

    Signed: *<patient name>* (Electronically signed & verified)
    Date: Current Date
    Date of Birth: On File

and at the time nothing in this product collected a patient signature or
a date of birth. Sending that to a covered entity asserts an execution
that never happened, on the one document whose whole value is that it
was executed.

So the answer said the true thing: the request is noted, the
authorisation is being obtained, and nothing is asked of them until it
is.

**Superseded in part, later the same day.** Patients now sign the
authorisation in the web app before any letter goes out, and a provider
who asks for it is sent it -- see tests/test_the_patient_actually_signs.py.
The letter in THIS file is what a case with nothing signed still says,
which is every case started before the capture existed, and it must go
on saying it. The template, meanwhile, now declares itself NOT EXECUTED
rather than printing a signature line, so the refusal below is pinned to
a property the template asserts about itself.
"""

import asyncio
from datetime import datetime, timezone
from unittest.mock import patch

import pytest

from database import NegotiationRepository
from engine import negotiator as negotiator_module
from engine.negotiator import (
    ACKNOWLEDGE_STATUSES,
    PROMISE_CHASE_STATUSES,
    PROMISED_REPLY_STATUSES,
    PROVIDER_RESPONDED_STATUSES,
    answer_authorisation_request_if_due,
    build_authorisation_request_answer_markdown,
    generate_hipaa_authorization,
    promise_kind,
)


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")


def _make(issues=None, **overrides):
    audit = {
        "provider_name": "QA Test Medical Center",
        "patient_name": "Jordan Q. Testcase",
        "account_number": "ACC-AUTH-1",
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
        account_number="ACC-AUTH-1",
        total_billed=4000.0,
        patient_due=4000.0,
        initial_offer=1000.0,
        audit_result=audit,
        initial_letter="# Formal dispute\n\nTest letter.",
        hipaa_auth_text=generate_hipaa_authorization(
            "Jordan Q. Testcase", "QA Test Medical Center", "ACC-AUTH-1"
        ),
        hospital_email="delivered+qa-hospital@resend.dev",
        **{"auto_pilot_enabled": 1, **overrides},
    )


def _at(negotiation_id, **fields):
    NegotiationRepository.update_fields(negotiation_id, **fields)
    return NegotiationRepository.get_negotiation(negotiation_id)


def _answer(neg, status="HIPAA_AUTH_PENDING", letter_sent=False):
    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        return_value={"message_id": "<auth@x>"},
    ) as dispatch:
        sent = answer_authorisation_request_if_due(neg, status, letter_sent)
    return sent, dispatch


# --- the status is ours to act on, not theirs to be chased for ------------


def test_the_provider_is_not_chased_for_a_document_we_owe_them():
    """It was in PROMISED_REPLY_STATUSES until 2026-12-23, so the chase
    fired at seven days asking for a statement, the documentation, or a
    decision -- all of which they may withhold until the authorisation is
    on file."""
    assert "HIPAA_AUTH_PENDING" not in PROMISED_REPLY_STATUSES
    assert "HIPAA_AUTH_PENDING" not in PROMISE_CHASE_STATUSES
    assert promise_kind("HIPAA_AUTH_PENDING") is None


def test_it_is_still_a_status_only_a_reply_can_reach():
    """The silence cadence must stay stopped. Only the promise chase
    finds nothing outstanding; "we have not heard from you" would still
    be a lie."""
    assert "HIPAA_AUTH_PENDING" in PROVIDER_RESPONDED_STATUSES


def test_it_gets_no_thank_you_either():
    assert "HIPAA_AUTH_PENDING" not in ACKNOWLEDGE_STATUSES
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        return_value={"message_id": "<x@x>"},
    ) as dispatch:
        assert negotiator_module.acknowledge_promise_if_due(neg, "HIPAA_AUTH_PENDING", False) is None
    dispatch.assert_not_called()


def test_the_two_answerable_sets_stay_in_step():
    """ACKNOWLEDGE_STATUSES is an alias now rather than a second
    hand-written set. Asserted so that it stays one: a status answered and
    never chased strands the case, and one chased and never answered is
    the bug that started all of this."""
    assert ACKNOWLEDGE_STATUSES == PROMISE_CHASE_STATUSES


# --- what the letter must not say -----------------------------------------


def test_the_letter_never_claims_an_authorisation_exists():
    """On a case with no signed authorisation. A case that HAS one says
    the opposite, and must -- see the enclosure tests in
    tests/test_the_patient_actually_signs.py."""
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    body = build_authorisation_request_answer_markdown(neg, "December 01, 2026")
    lowered = body.lower()
    for claim in (
        "enclosed",
        "attached",
        "please find",
        "signed authorisation is",
        "electronically signed",
        "current date",
        "164.508",
        "designation of authorized representative",
    ):
        assert claim not in lowered, claim


def test_the_stored_form_is_not_quietly_posted_out():
    """Where nothing was signed, the stored text is the engine's own
    unexecuted template, and this is the one letter whose subject IS the
    authorisation -- so enclosing it is the obvious move and the wrong
    one. A signed case encloses it on purpose; the flag is what tells
    the two apart."""
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    sent, dispatch = _answer(neg)
    assert sent is True
    kwargs = dispatch.call_args.kwargs
    assert kwargs["include_legal_attachment"] is False
    assert "Electronically signed" not in kwargs["letter_markdown"]


def test_the_template_it_refuses_to_send_says_so_itself():
    """The refusal above is pinned to its reason rather than left as a
    bare rule. The template used to close with "Signed: <name>
    (Electronically signed & verified)" over a literal "Date: Current
    Date", which read as executed; a patient's real authorisation is now
    captured in the web app, so the template is only ever the fallback
    for a case started without one, and it has to say that plainly."""
    form = generate_hipaa_authorization("Jordan Q. Testcase", "QA Test Medical Center", "ACC-AUTH-1")
    assert "NOT EXECUTED" in form
    assert "has not been signed" in form
    assert "(Electronically signed & verified)" not in form
    assert "Date: Current Date" not in form


# --- what it does say ------------------------------------------------------


def test_it_names_the_account_and_says_the_authorisation_is_coming():
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    body = build_authorisation_request_answer_markdown(neg, "December 01, 2026")
    assert "ACC-AUTH-1" in body
    assert "December 01, 2026" in body
    assert "Jordan Q. Testcase" in body
    assert "obtaining it" in body
    assert "in dispute" in body.lower()


def test_it_asks_them_for_nothing_they_cannot_give():
    """The chase asks for a statement, the documentation, or a decision.
    None of those may be released to us yet, which is the whole reason
    this letter exists instead."""
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    body = build_authorisation_request_answer_markdown(neg, None).lower()
    assert "itemized statement" not in body
    assert "written decision" not in body
    assert "settlement offer above" not in body
    assert "None" not in build_authorisation_request_answer_markdown(neg, None)


# --- the refusals ----------------------------------------------------------


def test_it_is_answered_once_for_the_life_of_the_case():
    """A provider who has to ask twice needs the document, not the
    sentence again."""
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    first, dispatch = _answer(neg)
    assert first is True
    dispatch.assert_called_once()
    assert NegotiationRepository.get_negotiation(neg["id"])["auth_request_answered_at"]

    again = NegotiationRepository.get_negotiation(neg["id"])
    second, dispatch2 = _answer(again)
    assert second is False
    dispatch2.assert_not_called()


@pytest.mark.parametrize("status", ["IN_REVIEW", "SETTLEMENT_AGREED", "COMPLETED", "DISPATCHED"])
def test_no_other_status_draws_this_letter(status):
    neg = _at(_make()["id"], status=status)
    sent, dispatch = _answer(neg, status=status)
    assert sent is False
    dispatch.assert_not_called()


def test_a_letter_already_going_out_answers_them():
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    sent, dispatch = _answer(neg, letter_sent=True)
    assert sent is False
    dispatch.assert_not_called()


def test_autopilot_off_means_a_person_is_driving():
    neg = _at(_make(auto_pilot_enabled=0)["id"], status="HIPAA_AUTH_PENDING")
    sent, dispatch = _answer(neg)
    assert sent is False
    dispatch.assert_not_called()


def test_a_finding_under_review_stops_it_too(monkeypatch):
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    neg = _at(
        _make(issues=[{"confidence": "low", "description": "Possible upcode", "disputed_amount": 500.0}])["id"],
        status="HIPAA_AUTH_PENDING",
    )
    sent, dispatch = _answer(neg)
    assert sent is False
    dispatch.assert_not_called()


def test_no_billing_email_sends_nothing_and_raises_nothing():
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING", hospital_email="")
    sent, dispatch = _answer(neg)
    assert sent is False
    dispatch.assert_not_called()


# --- the record ------------------------------------------------------------


def test_it_goes_out_on_the_existing_thread():
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    _, dispatch = _answer(neg)
    kwargs = dispatch.call_args.kwargs
    assert kwargs["in_reply_to"]
    assert neg["tracking_code"] in kwargs["subject"]


def test_the_status_is_left_alone_and_no_chase_is_spent():
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    _answer(neg)
    after = NegotiationRepository.get_negotiation(neg["id"])
    assert after["status"] == "HIPAA_AUTH_PENDING"
    assert (after["promise_chase_step"] or 0) == 0


def test_the_client_is_told_what_is_needed_and_from_whom():
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    _answer(neg)
    notices = [
        m for m in NegotiationRepository.get_negotiation(neg["id"])["messages"]
        if m["direction"] == "SYSTEM"
    ]
    assert notices
    body = (notices[-1]["content_markdown"] or "").lower()
    assert "written authorisation from you" in body
    # It must not send the customer to argue with the billing office.
    assert "you do not need to contact the provider" in body


def test_the_thread_records_the_answer():
    neg = _at(_make()["id"], status="HIPAA_AUTH_PENDING")
    _answer(neg)
    events = [
        (m.get("analysis") or {}).get("event")
        for m in NegotiationRepository.get_negotiation(neg["id"])["messages"]
    ]
    assert events.count("AUTHORISATION_REQUEST_ANSWERED") == 1


# --- the classifier --------------------------------------------------------


class TestTheOfflineClassifier:
    """Only the remote model produced HIPAA_AUTH_REQUESTED until now, so
    every OpenRouter outage filed these as a general inquiry."""

    def _cat(self, text):
        service = negotiator_module.NegotiationService(api_key="")
        return service._heuristic_analyze_response(
            text, 1000.0, 4000.0, "Jordan Q. Testcase", "QA Test Medical Center", "ACC-AUTH-1"
        )["category"]

    @pytest.mark.parametrize(
        "text",
        [
            "We require a signed authorization form before we can discuss this account.",
            "Please provide a HIPAA release before we respond further.",
            "We need a release of information on file for this patient.",
            "A consent form is required before any account details can be shared.",
            "We cannot speak with a third party without a power of attorney.",
        ],
    )
    def test_it_recognises_the_request(self, text):
        assert self._cat(text) == "HIPAA_AUTH_REQUESTED"

    def test_our_own_letterhead_quoted_back_is_not_a_request(self):
        """"authorized representative" is on every letter we send, so a
        reply tail quoting us would classify the hospital's message by
        our words. The trap REVISED_BILL_PATTERN fell into."""
        tail = (
            "Noted, thank you.\n\n"
            "> BillFixr Patient Financial Advocacy Services, authorized representative\n"
            "> on behalf of Jordan Q. Testcase\n"
        )
        assert self._cat(tail) != "HIPAA_AUTH_REQUESTED"

    def test_a_plain_acknowledgement_is_still_a_general_inquiry(self):
        assert self._cat("We have received your letter and will review it.") == "GENERAL_INQUIRY"

    def test_a_counter_offer_is_still_a_counter_offer(self):
        assert self._cat("We can offer a settlement of $2,000.00.") == "COUNTER_OFFER"


# --- end to end ------------------------------------------------------------


def _ingest(negotiation_id, text):
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    service = negotiator_module.NegotiationService(api_key="")
    service.api_key = ""
    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        return_value={"message_id": "<auth@x>"},
    ) as dispatch:
        result = asyncio.run(
            service.analyze_hospital_response(
                negotiation_id=negotiation_id,
                hospital_message_text=text,
                sender_email="billing@hospital.example",
                subject=f"RE: dispute [{neg['tracking_code']}]",
                inbound_message_id=f"<auth-{negotiation_id}@hospital.example>",
            )
        )
    return result, dispatch


class TestTheReportedGap:
    REQUEST = "We require a signed authorization form from the patient before we can discuss this account."

    def test_the_request_is_answered_rather_than_left_to_stall(self):
        neg = _at(_make()["id"], status="DISPATCHED")
        result, dispatch = _ingest(neg["id"], self.REQUEST)
        assert result["negotiation"]["status"] == "HIPAA_AUTH_PENDING"
        assert result["analysis"]["authorisation_request_answered"] is True
        dispatch.assert_called_once()
        assert "obtaining it" in dispatch.call_args.kwargs["letter_markdown"]

    def test_it_does_not_get_the_promise_acknowledgement_instead(self):
        neg = _at(_make()["id"], status="DISPATCHED")
        result, _ = _ingest(neg["id"], self.REQUEST)
        assert "promise_acknowledged" not in result["analysis"]

    def test_asking_twice_does_not_send_twice(self):
        neg = _at(_make()["id"], status="DISPATCHED")
        _, first = _ingest(neg["id"], self.REQUEST)
        first.assert_called_once()
        result, second = _ingest(neg["id"], "Reminder: we still need the signed authorization form.")
        second.assert_not_called()
        assert "authorisation_request_answered" not in result["analysis"]

    def test_a_failed_send_does_not_lose_the_reply(self):
        neg = _at(_make()["id"], status="DISPATCHED")
        service = negotiator_module.NegotiationService(api_key="")
        service.api_key = ""
        with patch(
            "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
            side_effect=RuntimeError("SMTP is down"),
        ):
            result = asyncio.run(
                service.analyze_hospital_response(
                    negotiation_id=neg["id"],
                    hospital_message_text=self.REQUEST,
                    sender_email="billing@hospital.example",
                    subject="RE: dispute",
                    inbound_message_id="<boom-auth@hospital.example>",
                )
            )
        assert result["negotiation"]["status"] == "HIPAA_AUTH_PENDING"
        assert "authorisation_request_answered" not in result["analysis"]
        # Unmarked, so a later pass can try again.
        assert not NegotiationRepository.get_negotiation(neg["id"])["auth_request_answered_at"]
