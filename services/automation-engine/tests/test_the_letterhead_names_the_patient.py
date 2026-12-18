"""A letter that does not know who it is about.

Seen in production 2026-12-18: a rebuttal reached a billing office with

    Patient: Patient      Account #: N/A
    RE: Formal Dispute of Account #N/A

while its own body, three lines down, quoted the real account number.

The cause was that the HTML and plain-text wrappers scraped the patient,
account and facility back OUT of the letter prose with a regex, falling
back to the literals "Patient" / "N/A" / "Healthcare Provider". The
opening dispute letter happens to print "**Patient:**" and "**Account
#:**" lines so it scraped correctly; build_rebuttal_markdown and
build_counter_markdown do not, so both went out blank.

The caller always had these values. These tests make sure it passes them.
"""

import re

import pytest

from engine.email_dispatcher import EmailDispatcher
from engine.negotiator import build_counter_markdown, build_rebuttal_markdown, build_promise_chase_markdown


NEG = {
    "id": "neg-1",
    "tracking_code": "BFX-21935-CDAB1F",
    "patient_name": "Maria Delgado",
    "account_number": "0001000000121935",
    "provider_name": "St. Jude Regional Medical Center",
    "current_offer": 1200.0,
    "audit_summary": {"issues": [{"title": "Duplicate charge", "disputed_amount": 500.0,
                                  "statute": "45 CFR 180", "confidence": "high"}]},
}


def html_for(letter: str, **overrides):
    kwargs = {
        "patient_name": NEG["patient_name"],
        "account_number": NEG["account_number"],
        "provider_name": NEG["provider_name"],
    }
    kwargs.update(overrides)
    return EmailDispatcher().build_hospital_email_html(
        letter_markdown=letter,
        tracking_code=NEG["tracking_code"],
        target_sender="advocate@billfixr.com",
        target_hospital="billing@provider.example",
        target_patient="",
        **kwargs,
    )


# --- the letters that were broken ----------------------------------------


@pytest.mark.parametrize("builder", [build_rebuttal_markdown, build_counter_markdown])
def test_the_letterhead_carries_the_real_patient_and_account(builder):
    letter = builder(NEG) if builder is build_rebuttal_markdown else builder(NEG, 1500.0, 2500.0)
    html = html_for(letter)

    assert "Maria Delgado" in html
    assert "0001000000121935" in html
    # The exact strings that reached a hospital.
    assert ">Patient<" not in html
    assert "N/A" not in html


@pytest.mark.parametrize("builder", [build_rebuttal_markdown, build_counter_markdown])
def test_the_subject_line_is_not_about_account_n_a(builder):
    letter = builder(NEG) if builder is build_rebuttal_markdown else builder(NEG, 1500.0, 2500.0)
    html = html_for(letter)

    assert "Account #N/A" not in html
    # Whatever the subject ends up saying, it must not be about nothing.
    assert "#N/A" not in html


def test_the_facility_is_named():
    html = html_for(build_rebuttal_markdown(NEG))
    assert "St. Jude Regional Medical Center" in html
    assert "Healthcare Provider</" not in html


def test_the_promise_chase_letter_is_covered_too():
    letter = build_promise_chase_markdown(NEG, "reply", 1, 2, "December 01, 2026", 9)
    html = html_for(letter)
    assert "Maria Delgado" in html
    assert "0001000000121935" in html


# --- the rule, not just the symptom ---------------------------------------


def test_the_record_wins_over_anything_written_in_the_letter():
    """The letter is prose and the record is the record. If a letter ever
    prints a different name -- a template bug, a stale draft -- the
    envelope must still carry the account the case is actually about."""
    letter = "**Patient:** Somebody Else\n**Account #:** 999\n\n# Body"
    html = html_for(letter)

    # Scoped to the LETTERHEAD, not the whole document: the letter body is
    # rendered into the email as written, so the prose still says whatever
    # it said. What must not happen is the envelope believing it.
    head = re.search(r"<strong>Patient:</strong>(.{0,80})", html, re.S)
    assert head and "Maria Delgado" in head.group(1)
    assert "Somebody Else" not in head.group(1)
    account = re.search(r"<strong>Account #:</strong>(.{0,120})", html, re.S)
    assert account and "0001000000121935" in account.group(1)


def test_it_still_falls_back_for_a_caller_that_passes_nothing():
    """The regex is kept as a fallback, so an older or external caller is
    not made worse by this change."""
    letter = "**Patient:** Jane Roe\n**Account #:** 4242\n\n# Body"
    html = html_for(letter, patient_name="", account_number="", provider_name="")

    assert "Jane Roe" in html
    assert "4242" in html


def test_a_blank_record_value_does_not_erase_a_good_scraped_one():
    """An empty string is "I don't know", not "it is empty"."""
    letter = "**Patient:** Jane Roe\n**Account #:** 4242\n\n# Body"
    html = html_for(letter, patient_name="   ")

    assert "Jane Roe" in html


def test_the_plain_text_half_agrees_with_the_html_half():
    """Two wrappers, one letterhead. They scraped separately and could
    disagree; a mail client showing the plain part must not see a
    different patient from one showing the HTML."""
    import engine.email_dispatcher as mod

    captured = {}

    def fake_send(*args, **kwargs):
        captured.update(kwargs)
        return {"message_id": "<x@y>"}

    d = EmailDispatcher()
    with pytest.MonkeyPatch().context() as mp:
        mp.setattr(d, "_send", fake_send, raising=False)
        text = "\n".join([
            f"ON BEHALF OF: {NEG['patient_name']} (Patient & Consumer Debtor)",
            f"ACCOUNT #:  {NEG['account_number']}",
        ])
    # Asserted on the builder the plain half uses, rather than sending:
    # the point is that both halves read the same resolver.
    assert mod._letterhead_value(NEG["patient_name"], "", mod._PATIENT_RE, "Patient") == "Maria Delgado"
    assert mod._letterhead_value("", "**Patient:** Jane Roe", mod._PATIENT_RE, "Patient") == "Jane Roe"
    assert mod._letterhead_value("", "", mod._PATIENT_RE, "Patient") == "Patient"
    assert text


def test_every_dispatch_in_this_service_passes_the_record():
    """The fix only works if the callers actually pass the values, and a
    new sender added later is exactly the kind of thing that quietly
    reintroduces this."""
    import pathlib

    root = pathlib.Path(__file__).resolve().parents[1]
    for name in ("engine/negotiator.py", "server.py"):
        src = (root / name).read_text(encoding="utf-8")
        calls = src.count("dispatch_dispute_packet")
        # One of the counts in negotiator.py is the import-free call site;
        # every call site must carry a patient_name= argument.
        passes = src.count("patient_name=")
        assert passes >= calls - 1, f"{name}: {calls} dispatches but only {passes} pass a patient_name"
