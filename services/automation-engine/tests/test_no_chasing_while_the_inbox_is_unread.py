"""A letter saying "you have not replied" needs us to have looked.

The mail host refused every login from 2026-12-26. The chase clock went on
counting, so hospitals that had written back were days away from being told
they had not.
"""

import asyncio
import socket

import pytest

import server
from engine.inbound_poller import InboundEmailPoller, inbound_poller
from engine.negotiator import NegotiationRepository
from tests.test_a_promise_deserves_an_answer import _at, _make


@pytest.fixture(autouse=True)
def _mailbox(monkeypatch):
    """A mailbox that is set up, in the state each test gives it."""
    monkeypatch.setattr(inbound_poller, "is_configured", lambda: True)
    monkeypatch.setattr(inbound_poller, "last_sync_error", None)
    monkeypatch.setattr(inbound_poller, "has_read_inbox", True)


@pytest.fixture
def sent(monkeypatch):
    letters = []

    def dispatch(**kwargs):
        letters.append(kwargs)
        return {"status": "SENT", "message_id": "<m@x>"}

    monkeypatch.setattr(server.email_dispatcher, "dispatch_dispute_packet", dispatch)
    return letters


def _refused(monkeypatch):
    monkeypatch.setattr(inbound_poller, "last_sync_error", "error: LOGIN failed for advocate")


def test_a_follow_up_waits_and_then_goes_out(monkeypatch, sent):
    neg = _make()
    _at(neg["id"], status="DISPATCHED")
    _refused(monkeypatch)

    held = asyncio.run(server.cadence_tick(neg["id"]))

    assert held["status"] == "inbox_unread"
    assert "LOGIN" not in str(held), "the mail host's own words stay in the log"
    assert sent == []
    assert not NegotiationRepository.get_negotiation(neg["id"]).get("cadence_step")

    monkeypatch.setattr(inbound_poller, "last_sync_error", None)
    assert asyncio.run(server.cadence_tick(neg["id"]))["status"] == "success"
    assert len(sent) == 1


def test_a_promise_chase_waits_even_when_the_chases_are_spent(monkeypatch, sent):
    neg = _make()
    _at(neg["id"], status="IN_REVIEW", promise_chase_step=99)
    _refused(monkeypatch)

    assert asyncio.run(server.promise_chase_tick(neg["id"]))["status"] == "inbox_unread"
    assert sent == []


def test_a_service_that_has_not_looked_yet_does_not_chase(monkeypatch, sent):
    # A restart clears the error as well, so "no error" is not "read".
    neg = _make()
    _at(neg["id"], status="DISPATCHED")
    monkeypatch.setattr(inbound_poller, "has_read_inbox", False)

    assert asyncio.run(server.cadence_tick(neg["id"]))["status"] == "inbox_unread"
    assert sent == []


def test_no_mailbox_at_all_is_not_a_reason_to_wait(monkeypatch):
    monkeypatch.setattr(inbound_poller, "is_configured", lambda: False)
    monkeypatch.setattr(inbound_poller, "has_read_inbox", False)
    assert inbound_poller.unread_reason() is None


def _poller(monkeypatch):
    poller = InboundEmailPoller()
    monkeypatch.setattr(poller, "is_configured", lambda: True)
    return poller


def test_a_clean_read_of_an_empty_inbox_counts(monkeypatch):
    poller = _poller(monkeypatch)
    assert poller.unread_reason()
    monkeypatch.setattr(poller, "_fetch_recent_raw_messages", lambda _n: [])
    asyncio.run(poller.sync_inbound_emails())
    assert poller.unread_reason() is None


def test_mail_waiting_that_cannot_be_read_is_a_failure(monkeypatch):
    class Stuck:
        def __init__(self, *_a, **_k):
            pass

        def login(self, *_a):
            pass

        def select(self, _box):
            pass

        def response(self, code):
            return code, [b"1"]

        def uid(self, command, *_a):
            return self.search() if command == "SEARCH" else self.fetch()

        def search(self, *_a):
            return "OK", [b"1 2"]

        def fetch(self, *_a):
            raise socket.timeout("The read operation timed out")

        def logout(self):
            pass

    monkeypatch.setattr("engine.inbound_poller.imaplib.IMAP4_SSL", Stuck)
    poller = _poller(monkeypatch)
    asyncio.run(poller.sync_inbound_emails())
    assert "timed out" in poller.unread_reason()
