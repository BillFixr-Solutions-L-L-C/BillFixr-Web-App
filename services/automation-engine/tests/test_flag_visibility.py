"""The two autopilot flags, as /api/health reports them.

Added 2026-12-10, when AUTOPILOT_HOLD_FOR_REVIEW was set to "0". Nothing
reported either flag, and that is what made the 18-day stall invisible:
cases sat at awaiting_response and the only way to find out that a flag was
holding them was to read the code and guess at the dashboard.

These tests pin the part that matters -- that health reports the flags as
the engine will actually read them, including the fallback that catches
people out.
"""

import pytest
from fastapi.testclient import TestClient

from engine.audit_engine import autopilot_holds_for_review, letter_high_confidence_only
from server import app

client = TestClient(app)


@pytest.fixture(autouse=True)
def _clear_flags(monkeypatch):
    for name in ("AUTOPILOT_HOLD_FOR_REVIEW", "LETTER_HIGH_CONFIDENCE_ONLY"):
        monkeypatch.delenv(name, raising=False)


def _health() -> dict:
    return client.get("/api/health").json()


def test_health_reports_both_flags_off_by_default():
    data = _health()
    assert data["autopilot_holds_for_review"] is False
    assert data["letter_high_confidence_only"] is False


def test_health_reports_the_configuration_we_want_for_launch(monkeypatch):
    """The pair set on 2026-12-10: cases keep moving, letters stay cautious."""
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")
    monkeypatch.setenv("LETTER_HIGH_CONFIDENCE_ONLY", "1")
    data = _health()
    assert data["autopilot_holds_for_review"] is False
    assert data["letter_high_confidence_only"] is True


def test_the_letter_flag_follows_the_hold_when_it_is_unset(monkeypatch):
    """The trap worth reporting.

    Unset, LETTER_HIGH_CONFIDENCE_ONLY takes AUTOPILOT_HOLD_FOR_REVIEW's
    value. So setting the hold to "0" and nothing else quietly puts every
    finding the audit made into a letter to a hospital -- including the ones
    the engine grades as unverified. Every blueprint now sets the letter
    flag explicitly beside the hold; this is why.
    """
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    assert letter_high_confidence_only() is True
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")
    assert letter_high_confidence_only() is False
    # Explicit wins over the fallback, which is what the blueprints rely on.
    monkeypatch.setenv("LETTER_HIGH_CONFIDENCE_ONLY", "1")
    assert letter_high_confidence_only() is True


def test_the_flags_are_read_per_request(monkeypatch):
    # Binding env at import is a bug this codebase has produced repeatedly,
    # and here it would mean health describes a configuration the engine
    # stopped using at its last restart.
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "1")
    assert _health()["autopilot_holds_for_review"] is True
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")
    assert _health()["autopilot_holds_for_review"] is False


def test_health_agrees_with_the_functions_the_engine_decides_with(monkeypatch):
    # Not a tautology: the point is that health cannot drift into reporting
    # one thing while findings_for_letter and autopilot_blocked use another.
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")
    monkeypatch.setenv("LETTER_HIGH_CONFIDENCE_ONLY", "1")
    data = _health()
    assert data["autopilot_holds_for_review"] == autopilot_holds_for_review()
    assert data["letter_high_confidence_only"] == letter_high_confidence_only()
