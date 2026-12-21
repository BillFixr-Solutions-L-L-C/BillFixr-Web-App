"""Open tracking on the letters the engine sends.

The web app's appeal letter got a self-hosted open pixel first (it builds
its own HTML and could sign its own URL). The engine's letters -- the
opening dispute, the rebuttals, the counter-offers, the promise chases --
are most of what actually reaches a hospital, and carried nothing.

The engine does not sign anything. The web app mints the URL at
negotiation start, the engine stores it on the negotiation and repeats it
in every letter. That asymmetry is the point: a signed pixel URL is a write
into a case's open history, so an engine able to mint one could forge opens
against any case id. It can only drop the pixel.

Which makes validation the engine's whole job here. The URL arrives over an
API call and is embedded in mail sent to a third party, so it is checked
against the one prefix it may have rather than trusted for having arrived
authenticated.
"""

import os
import pytest

from engine.email_dispatcher import EmailDispatcher
from engine.letter_open_pixel import ALLOWED_PREFIX, is_our_pixel, pixel_html


CASE = "11111111-1111-1111-1111-111111111111"
REAL = f"{ALLOWED_PREFIX}{CASE}.0123456789abcdef01234567"


class TestWhatCountsAsOurPixel:
    def test_accepts_the_url_the_web_app_mints(self):
        assert is_our_pixel(REAL) is True

    @pytest.mark.parametrize(
        "url",
        [
            None,
            "",
            # Someone else's host, including ones that merely start the same
            # way or sit under a lookalike domain.
            "https://www.billfixr.com.evil.test/api/track/open/x",
            "https://evil.test/api/track/open/x",
            "http://www.billfixr.com/api/track/open/x",
            "https://billfixr.com/api/track/open/x",
            "https://www.billfixr.com/api/track/opened/x",
            # Right prefix, but carrying something other than a token.
            f"{ALLOWED_PREFIX}x/../../admin",
            f"{ALLOWED_PREFIX}x?next=https://evil.test",
            f"{ALLOWED_PREFIX}x#fragment",
            f'{ALLOWED_PREFIX}x" onerror="alert(1)',
            f"{ALLOWED_PREFIX}x'>",
            f"{ALLOWED_PREFIX}x y",
            # Nothing after the prefix at all.
            ALLOWED_PREFIX,
            # No scheme and no path, so nothing but the prefix check stands
            # between these and an <img src> pointing at someone else.
            "evil.test",
            "tracker.evil.test",
            "11111111-1111-1111-1111-111111111111.0123456789abcdef01234567",
        ],
    )
    def test_rejects_anything_else(self, url):
        assert is_our_pixel(url) is False
        assert pixel_html(url) == ""

    def test_rejects_an_absurdly_long_url(self):
        assert is_our_pixel(ALLOWED_PREFIX + "a" * 500) is False

    def test_rejects_a_non_string(self):
        assert is_our_pixel(12345) is False

    def test_renders_a_one_by_one_image(self):
        html = pixel_html(REAL)
        assert REAL in html
        assert 'width="1"' in html and 'height="1"' in html


@pytest.fixture
def dispatcher(monkeypatch):
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.setenv("RESEND_API_KEY", "re_test_key")
    monkeypatch.setenv("SMTP_FROM", "advocate@billfixr.com")
    return EmailDispatcher()


def build(dispatcher, **overrides):
    os.environ.pop("PYTEST_CURRENT_TEST", None)
    os.environ.pop("TESTING", None)
    kwargs = dict(
        letter_markdown="# Dispute\n\nPlease review.",
        tracking_code="BFX-1",
        target_sender="advocate@billfixr.com",
        target_hospital="billing@hospital.example",
        target_patient="",
    )
    kwargs.update(overrides)
    return dispatcher.build_hospital_email_html(**kwargs)


class TestTheLetterItself:
    def test_carries_the_pixel(self, dispatcher):
        assert REAL in build(dispatcher, open_pixel_url=REAL)

    def test_goes_out_without_one_when_there_is_none(self, dispatcher):
        html = build(dispatcher, open_pixel_url="")
        assert "/api/track/open/" not in html
        # The letter is still a letter.
        assert "Please review." in html or "Dispute" in html

    def test_drops_a_url_that_is_not_ours(self, dispatcher):
        html = build(dispatcher, open_pixel_url="https://evil.test/api/track/open/x")
        assert "evil.test" not in html

    def test_an_older_caller_still_works(self, dispatcher):
        # Every call site passes it, but the parameter is optional, and a
        # missing pixel must not break a letter.
        html = build(dispatcher)
        assert "/api/track/open/" not in html


# --- end to end, through the API the web app actually calls ------------

import uuid

import server
from fastapi.testclient import TestClient

client = TestClient(server.app)

AUDIT = {
    "provider_name": "North Valley Hospital",
    "patient_name": "Jordan Taylor",
    "account_number": "IMG12345",
    "total_billed": 4450.00,
    "patient_due": 4450.00,
    "issues": [],
}


def start(pixel):
    # A fresh case id each time: the engine returns the existing negotiation
    # for an external_ref it has already seen, so sharing one would make
    # every test after the first assert against the first one's row.
    case_id = str(uuid.uuid4())
    body = {
        "audit_result": AUDIT,
        "initial_offer": 1850.00,
        "hospital_email": "billing@hospital.example",
        "commitment_paid": True,
        "commitment_payment_ref": "pi_commit_pixel",
        "external_ref": case_id,
    }
    if pixel is not None:
        body["open_pixel_url"] = pixel
    res = client.post("/api/negotiations/start", json=body)
    assert res.status_code == 200, res.text
    neg_id = res.json()["id"]
    return client.get(f"/api/negotiations/{neg_id}").json()


class TestWhatTheEngineStores:
    def test_keeps_the_url_for_every_later_letter(self):
        # Stored rather than used once: the opening letter is one of five or
        # six a negotiation sends, and the rest are built weeks later with
        # no call from the web app to carry it.
        assert start(REAL).get("open_pixel_url") == REAL

    def test_stores_nothing_when_the_url_is_not_ours(self):
        assert not start("https://evil.test/api/track/open/x").get("open_pixel_url")

    def test_a_start_with_no_pixel_still_starts(self):
        neg = start(None)
        assert neg["status"]
        assert not neg.get("open_pixel_url")
