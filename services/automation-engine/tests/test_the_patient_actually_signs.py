"""The patient's authorisation is real, so it can be enclosed.

The other half of gap 7. tests/test_an_authorisation_request_is_answered.py
(2026-12-23) answered a provider who asked for written authorisation, but
could only say "we are obtaining it": nothing in this product collected a
patient signature, and `generate_hipaa_authorization` rendered a template
that closed with

    Signed: *<patient name>* (Electronically signed & verified)
    Date: Current Date
    Date of Birth: On File

So `include_legal_attachment` was False at every one of the ten call
sites, `hipaa_auth_text` was stored and read back by nothing, and every
dispute letter signed off "Authorized Representative on behalf of
<patient>" with nothing behind the sentence.

Patients now sign in the web app before any letter goes out, and the
engine's part is small and specific:

  - a signed authorisation supplied at /api/negotiations/start is stored
    verbatim and enclosed with the dispute packet;
  - a case started without one keeps today's behaviour, and the template
    it stores now says NOT EXECUTED on its face so that enclosing it by
    mistake misleads nobody;
  - which of the two it is comes from the recorded flag, never from
    reading the text, because the text was exactly what could not be
    trusted.
"""

from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

import server
from database import NegotiationRepository
from engine.negotiator import (
    authorisation_is_signed,
    answer_authorisation_request_if_due,
    build_authorisation_request_answer_markdown,
    generate_hipaa_authorization,
)

client = TestClient(server.app)

# What src/lib/hipaaAuthorization.ts composes and the web app stores
# verbatim. The engine never writes this; it only carries it.
SIGNED = """# DESIGNATION OF AUTHORIZED REPRESENTATIVE & HIPAA RELEASE OF INFORMATION
**(Pursuant to 45 C.F.R. 164.508 and State Patient Privacy Laws)**

**1. PATIENT IDENTIFICATION:**
- **Patient Name:** Jordan Q. Testcase
- **Date of Birth:** 03/02/1984
- **Provider / Facility:** QA Test Medical Center
- **Account / Medical Record Number:** ACC-SIGN-1

**ELECTRONIC SIGNATURE:**
Signed: **Jordan Q. Testcase**
Date of signature: December 23, 2026
"""

AUDIT = {
    "provider_name": "QA Test Medical Center",
    "patient_name": "Jordan Q. Testcase",
    "account_number": "ACC-SIGN-1",
    "total_billed": 4000.0,
    "patient_due": 4000.0,
    "issues": [{"confidence": "high", "description": "Duplicate line", "disputed_amount": 500.0}],
    "settlement_options": {"aggressive_offer": 1000.0, "fair_market_offer": 1400.0},
}


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)


def _start(**overrides):
    """Starts a negotiation and returns (record, dispatch mock)."""
    body = {
        "audit_result": AUDIT,
        "initial_offer": 1000.0,
        "hospital_email": "delivered+qa-hospital@resend.dev",
        "commitment_paid": True,
        "external_ref": f"case-{overrides.pop('ref', 'sign-1')}",
        **overrides,
    }
    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        return_value={"message_id": "<sign@x>"},
    ) as dispatch:
        response = client.post("/api/negotiations/start", json=body)
    assert response.status_code == 200, response.text
    return response.json(), dispatch


# --- a signed authorisation is the patient's document ----------------------


def test_the_signed_authorisation_is_stored_exactly_as_they_agreed_to_it():
    """Not regenerated, not reformatted. The whole value of an
    authorisation is being able to show what was authorised."""
    record, _ = _start(hipaa_authorization=SIGNED, patient_dob="1984-03-02", ref="verbatim")
    stored = NegotiationRepository.get_negotiation(record["id"])
    # Trimmed at the ends and otherwise untouched: surrounding blank
    # lines are not part of the document, every other character is.
    assert stored["hipaa_authorization_text"] == SIGNED.strip()


def test_the_signed_authorisation_is_enclosed_with_the_dispute():
    """The letter calls us their authorised representative. Where there
    is a document behind that sentence, the provider reads it rather than
    taking our word for it."""
    _, dispatch = _start(hipaa_authorization=SIGNED, ref="enclosed")
    kwargs = dispatch.call_args.kwargs
    assert kwargs["include_legal_attachment"] is True
    assert kwargs["hipaa_authorization_text"] == SIGNED.strip()


def test_the_case_records_that_it_was_signed():
    record, _ = _start(hipaa_authorization=SIGNED, ref="flagged")
    stored = NegotiationRepository.get_negotiation(record["id"])
    assert stored["hipaa_authorization_signed"] in (1, True)
    assert authorisation_is_signed(stored) is True


# --- a case started without one keeps the old behaviour --------------------


def test_without_one_nothing_is_enclosed():
    record, dispatch = _start(ref="unsigned")
    assert dispatch.call_args.kwargs["include_legal_attachment"] is False
    stored = NegotiationRepository.get_negotiation(record["id"])
    assert stored["hipaa_authorization_signed"] in (0, False, None)
    assert authorisation_is_signed(stored) is False


def test_a_scrap_of_text_is_not_a_legal_instrument():
    """Same idea as the dispute letter's own floor: a field with a few
    characters in it is a mistake, not a signed authorisation, and the
    one thing that must not happen is enclosing it as one."""
    record, dispatch = _start(hipaa_authorization="ok", ref="scrap")
    assert dispatch.call_args.kwargs["include_legal_attachment"] is False
    stored = NegotiationRepository.get_negotiation(record["id"])
    assert "DESIGNATION OF AUTHORIZED REPRESENTATIVE" in stored["hipaa_authorization_text"]
    assert "NOT EXECUTED" in stored["hipaa_authorization_text"]


def test_whitespace_is_not_a_signature():
    record, dispatch = _start(hipaa_authorization="   \n\n   ", ref="blank")
    assert dispatch.call_args.kwargs["include_legal_attachment"] is False
    assert authorisation_is_signed(NegotiationRepository.get_negotiation(record["id"])) is False


def test_the_fallback_template_says_it_is_unexecuted():
    form = generate_hipaa_authorization("Jordan Q. Testcase", "QA Test Medical Center", "ACC-SIGN-1")
    assert "NOT EXECUTED" in form
    assert "has not been signed" in form
    # The two lines that made it read as executed.
    assert "(Electronically signed & verified)" not in form
    assert "Date: Current Date" not in form


def test_signed_is_read_from_the_flag_and_never_from_the_text():
    """The template used to read as though it had been signed, which is
    the entire reason the flag exists. A case whose text looks executed
    but whose flag is clear is not signed."""
    assert authorisation_is_signed({"hipaa_authorization_signed": 0, "hipaa_authorization_text": SIGNED}) is False
    assert authorisation_is_signed({"hipaa_authorization_signed": 1, "hipaa_authorization_text": ""}) is False
    assert authorisation_is_signed({"hipaa_authorization_signed": 1, "hipaa_authorization_text": SIGNED}) is True


# --- answering a provider who asks for it ---------------------------------


def _signed_case(ref):
    record, _ = _start(hipaa_authorization=SIGNED, ref=ref)
    NegotiationRepository.update_fields(record["id"], status="HIPAA_AUTH_PENDING")
    return NegotiationRepository.get_negotiation(record["id"])


def _answer(neg):
    with patch(
        "engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet",
        return_value={"message_id": "<auth@x>"},
    ) as dispatch:
        sent = answer_authorisation_request_if_due(neg, "HIPAA_AUTH_PENDING", False)
    return sent, dispatch


def test_a_provider_who_asks_for_it_is_sent_it():
    neg = _signed_case("asked")
    sent, dispatch = _answer(neg)
    assert sent is True
    kwargs = dispatch.call_args.kwargs
    assert kwargs["include_legal_attachment"] is True
    assert kwargs["hipaa_authorization_text"] == SIGNED.strip()


def test_the_letter_says_it_is_enclosed_rather_than_coming():
    neg = _signed_case("wording")
    body = build_authorisation_request_answer_markdown(neg, "December 01, 2026", enclosed=True)
    lowered = body.lower()
    assert "enclosed" in lowered
    # The old answer, which would now be false.
    assert "we are obtaining it" not in lowered
    assert "will provide it to this thread" not in lowered


def test_the_enclosing_letter_still_states_the_limits_of_what_was_signed():
    """A provider reading an authorisation is entitled to know its
    scope: this account's billing records, not the medical record, and
    revocable."""
    neg = _signed_case("limits")
    body = build_authorisation_request_answer_markdown(neg, None, enclosed=True)
    assert "164.508" in body
    assert "psychotherapy notes" in body
    assert "revoked" in body.lower()


def test_the_unsigned_answer_is_unchanged():
    """The honest answer is still the right one for a case with nothing
    signed, and it must not start claiming an enclosure."""
    neg = _signed_case("unsigned-wording")
    body = build_authorisation_request_answer_markdown(neg, "December 01, 2026")
    lowered = body.lower()
    assert "we are obtaining it" in lowered
    assert "enclosed" not in lowered
    assert "attached" not in lowered


def test_the_customer_is_told_which_of_the_two_happened():
    """Two different things to say: "we sent them the one you signed" and
    "we need yours". Telling a patient who already signed that we need
    their signature sends them looking for something to do."""
    neg = _signed_case("notice")
    _answer(neg)
    notices = [
        m for m in NegotiationRepository.get_negotiation(neg["id"])["messages"]
        if m["direction"] == "SYSTEM"
    ]
    assert notices, "the client should have been told"
    blob = f"{notices[-1]['subject'] or ''} {notices[-1]['content_markdown'] or ''}".lower()
    assert "you signed" in blob
    assert "our team will contact you" not in blob
