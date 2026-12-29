"""The mail host refused the login for three days and health said replies were read."""

import pytest
from fastapi.testclient import TestClient

from engine.inbound_poller import inbound_poller
from server import app

client = TestClient(app)


@pytest.fixture(autouse=True)
def _restore():
    before = inbound_poller.last_sync_error
    yield
    inbound_poller.last_sync_error = before


REFUSED = "error: b\"LOGIN Authentication failed. Viewing emails has been disabled for this user's account.\""


def test_a_refused_login_is_retried_slowly():
    inbound_poller.last_sync_error = REFUSED
    assert inbound_poller.seconds_until_next_poll() == 600


@pytest.mark.parametrize("error", [None, "TimeoutError: The read operation timed out"])
def test_anything_else_is_retried_at_the_usual_pace(error):
    inbound_poller.last_sync_error = error
    assert inbound_poller.seconds_until_next_poll() == 30


def test_health_reports_the_last_read_without_the_reason():
    inbound_poller.last_sync_error = REFUSED
    body = client.get("/api/health")
    assert body.json()["last_inbox_read_failed"] is True
    assert "Viewing emails" not in body.text

    inbound_poller.last_sync_error = None
    assert client.get("/api/health").json()["last_inbox_read_failed"] is False
