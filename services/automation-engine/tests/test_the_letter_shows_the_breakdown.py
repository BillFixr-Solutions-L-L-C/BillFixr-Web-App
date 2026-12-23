"""The appeal letter shows the breakdown again.

Reported 2026-12-22, item #9: "go back to the prev appeal letter that
shows the breakdown."

What "the breakdown" is: the BILLING ITEMS TO VERIFY table in
`_generate_fallback_letter` -- a row per verified finding carrying the
disputed amount, the statutory authority it rests on and the remedy
demanded.

How it went missing. Until 5663d50 ("Speed up scan, decouple letter
drafting, and add live progress", 2026-12-14) `cases.appeal_letter_text`
was read back from the negotiation's first OUTBOUND message, so it was
the letter the engine had built and sent -- the deterministic template,
breakdown included. That commit moved drafting earlier, to
/api/generate-letter, which asks the model to write the letter. The
system prompt does ask for the same table, and the drafting model was
dropped from deepseek-v4-pro to v4.1-flash in the same commit; a smaller
model is not reliable about emitting a markdown table.

Why it is not merely cosmetic: /api/negotiations/start prefers a supplied
`dispute_letter` of 120 characters or more over building its own, and
startNegotiationForCase passes `appeal_letter_text` straight into it. So
the drafted letter is not a preview of the letter -- it IS the letter.
The breakdown was missing from what the provider received, not just from
what the customer read.

`exact` returns the deterministic letter instead. The same refusal
build_rebuttal_markdown already makes for the rebuttal: "Free-form drafts
can invent offers and cite outside authorities, so they are not sent
automatically."
"""

import re

import pytest
from fastapi.testclient import TestClient

import server
from engine.letter_generator import LetterGenerator

client = TestClient(server.app)

AUDIT = {
    "provider_name": "North Valley Hospital",
    "patient_name": "Jordan Taylor",
    "account_number": "IMG12345",
    "total_billed": 4450.00,
    "patient_due": 4450.00,
    "issues": [
        {
            "title": "Duplicate laboratory panel",
            "confidence": "high",
            "description": "85025 billed twice on the same encounter",
            "disputed_amount": 240.00,
            "statute": "CMS National Correct Coding Initiative (NCCI)",
            "remedy": "Remove the duplicated line",
        },
        {
            "title": "Upcoded office visit",
            "confidence": "high",
            "description": "99215 billed for a 12 minute visit",
            "disputed_amount": 185.50,
            "statute": "CMS National Correct Coding Initiative (NCCI)",
            "remedy": "Rebill at the correct level",
        },
    ],
}

OFFER = 1850.00


def post(**overrides):
    body = {"audit_result": AUDIT, "settlement_offer": OFFER, **overrides}
    return client.post("/api/generate-letter", json=body)


def table_rows(letter: str):
    """The data rows of the breakdown table, header and rule excluded."""
    rows = [l.strip() for l in letter.splitlines() if l.strip().startswith("|")]
    return [r for r in rows if "---" not in r and "Dispute Category" not in r]


# --- the breakdown is back -------------------------------------------------


def test_the_exact_letter_carries_the_breakdown_table():
    res = post(exact=True)
    assert res.status_code == 200
    letter = res.json()["letter_markdown"]
    assert "## BILLING ITEMS TO VERIFY" in letter
    assert "| Dispute Category & Reason | Disputed Amount | Statutory / Legal Authority | Demanded Remedy |" in letter


def test_every_verified_finding_gets_a_row_with_its_own_figure():
    letter = post(exact=True).json()["letter_markdown"]
    rows = table_rows(letter)
    assert len(rows) == 2, rows
    assert any("Duplicate laboratory panel" in r and "-$240.00" in r for r in rows), rows
    assert any("Upcoded office visit" in r and "-$185.50" in r for r in rows), rows


def test_each_row_names_the_authority_and_the_remedy():
    """A disputed figure with nothing behind it is a complaint, not a
    dispute -- the table's other two columns are what make it one."""
    rows = table_rows(post(exact=True).json()["letter_markdown"])
    for row in rows:
        assert "CMS National Correct Coding Initiative (NCCI)" in row, row
    assert any("Remove the duplicated line" in r for r in rows)
    assert any("Rebill at the correct level" in r for r in rows)


def test_it_is_the_letter_the_start_endpoint_would_have_built():
    """The whole point. If these two ever drift, the customer is reading
    one letter and the provider is receiving another -- which is the
    state this bug put the product in."""
    served = post(exact=True).json()["letter_markdown"]
    built = LetterGenerator(api_key="").build_first_letter(AUDIT, OFFER)
    assert served == built


def test_it_needs_no_model_at_all(monkeypatch):
    """Offline and synchronous: no API key, no fallback model, no retry.
    A letter that cannot be drafted is a letter that cannot be sent, and
    this path removes that failure mode from the flow."""
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    res = post(exact=True)
    assert res.status_code == 200
    assert res.json()["model_used"] == "deterministic-template"
    assert "BILLING ITEMS TO VERIFY" in res.json()["letter_markdown"]


def test_the_same_audit_gives_the_same_letter():
    a = post(exact=True).json()["letter_markdown"]
    b = post(exact=True).json()["letter_markdown"]
    assert a == b


# --- what it must still say ------------------------------------------------


def test_it_carries_the_settlement_offer_and_the_account():
    letter = post(exact=True).json()["letter_markdown"]
    assert f"${OFFER:,.2f}" in letter
    assert "IMG12345" in letter
    assert "North Valley Hospital" in letter
    assert "Jordan Taylor" in letter
    # No bracket placeholders -- the complaint the system prompt opens with.
    assert not re.search(r"\[(Your|City|Email|Phone|Date)[^\]]*\]", letter)


def test_a_bill_with_no_verified_findings_asks_rather_than_invents():
    """The table still has to exist, and it must not print a dollar
    figure nobody stands behind."""
    letter = post(exact=True, audit_result={**AUDIT, "issues": []}).json()["letter_markdown"]
    rows = table_rows(letter)
    assert len(rows) == 1, rows
    assert "itemized statement" in rows[0].lower()
    assert "To be confirmed" in rows[0]
    assert "-$0.00" not in letter


LOW_CONFIDENCE = {
    "title": "Possible facility fee duplication",
    "confidence": "low",
    "disputed_amount": 900.00,
    "statute": "CMS National Correct Coding Initiative (NCCI)",
}


def test_the_breakdown_obeys_the_confidence_flag(monkeypatch):
    """findings_for_letter decides what the table may claim, and it is
    read per call so the dashboard can change it without a redeploy.

    Both states are asserted because the flag is OFF by default -- which
    surprised me while writing these: the breakdown carries every finding
    the audit produced, hunches included, unless someone turns
    LETTER_HIGH_CONFIDENCE_ONLY on. That is existing, deliberate and
    configurable behaviour, not something this change touches; it is
    pinned here so that a later change to the default is a visible
    decision rather than a quiet one.
    """
    audit = {**AUDIT, "issues": [*AUDIT["issues"], LOW_CONFIDENCE]}

    monkeypatch.delenv("LETTER_HIGH_CONFIDENCE_ONLY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")
    letter = post(exact=True, audit_result=audit).json()["letter_markdown"]
    assert len(table_rows(letter)) == 3
    assert "Possible facility fee duplication" in letter

    monkeypatch.setenv("LETTER_HIGH_CONFIDENCE_ONLY", "1")
    letter = post(exact=True, audit_result=audit).json()["letter_markdown"]
    rows = table_rows(letter)
    assert len(rows) == 2, rows
    assert "Possible facility fee duplication" not in letter
    assert "-$900.00" not in letter


# --- the old path is still there -------------------------------------------


def test_the_model_path_is_untouched_by_default():
    """`exact` is opt-in. Nothing else that calls this endpoint changes
    behaviour, including anything outside this repo."""
    assert server.LetterRequest(audit_result={}, settlement_offer=0.0).exact is False


def test_a_pipe_in_a_finding_cannot_break_the_table():
    """The cell sanitiser earns its place here: one stray pipe in a
    description and the breakdown stops rendering as a table at all."""
    audit = {
        **AUDIT,
        "issues": [{
            "title": "Duplicate | panel",
            "confidence": "high",
            "disputed_amount": 240.00,
            "statute": "CMS National Correct Coding Initiative (NCCI)",
            "remedy": "Remove | the line",
        }],
    }
    rows = table_rows(post(exact=True, audit_result=audit).json()["letter_markdown"])
    assert len(rows) == 1
    assert rows[0].count("|") == 5, rows[0]
    assert "Duplicate / panel" in rows[0]


def test_an_audit_that_cites_something_unapproved_is_refused_as_a_bad_request():
    """build_first_letter raises rather than send an invented authority.
    A 500 would read as "the engine is broken" when the audit is what is
    wrong."""
    audit = {
        **AUDIT,
        "issues": [{
            "title": "Invented rule",
            "confidence": "high",
            "disputed_amount": 10.0,
            "statute": "42 U.S.C. § 9999",
        }],
    }
    res = post(exact=True, audit_result=audit)
    assert res.status_code == 400
    assert "approved list" in res.json()["detail"]


def test_the_letter_is_plain_text_and_not_half_html():
    """The letter is rendered twice: the dispatcher turns it into HTML for
    the provider, and the web app draws it into the customer's PDF, where
    every character is escaped and shown as written. An HTML entity in the
    source therefore reached the customer as the literal text "&bull;".
    The dispatcher cuts the letter off at "Respectfully submitted," and
    appends its own signature block, so the line this was on was only ever
    seen by the customer -- it was wrong for the only reader it had."""
    letter = LetterGenerator(api_key="").build_first_letter(AUDIT, OFFER)
    for entity in ("&bull;", "&nbsp;", "&amp;", "&mdash;", "&ndash;", "&quot;"):
        assert entity not in letter, f"{entity} is HTML, and this letter is plain text"
    assert "• Case Reference:" in letter
