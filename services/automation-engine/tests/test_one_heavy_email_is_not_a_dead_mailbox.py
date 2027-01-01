"""Every poll was timing out, and the product called it success.

Found 2026-12-23 while checking why a provider's itemised bill still
would not appear after it had been made visible, readable and storable:

    22:50-23:00Z  x22  Error during IMAP sync: The read operation timed out

Twenty-two failures in ten minutes, against a poll every thirty seconds.
That is not a slow inbox, it is no inbox: no provider reply was ingested
for hours, and nobody could tell, because the whole fetch sat in one try
whose failure threw away every message already read AND the manual sync
route answered

    {"status": "success", "new_messages_processed": 0}

which reads exactly like an inbox with no new mail.

The cause was the mail itself. The fetch pulled up to fifty full RFC822
messages on a fifteen-second socket timeout; a provider began replying
with five phone photos of an itemised bill, the inbox filled with
multi-megabyte mail, and fifty of those do not arrive in fifteen seconds.

So a fetch now keeps what it read, newest first, and is bounded by time
rather than by the hope that fifty messages fit. The next poll continues
from where this one stopped, and a sync that failed says so.
"""

from __future__ import annotations

import socket

import pytest

from engine.inbound_poller import InboundEmailPoller, _env_seconds


class _FakeIMAP:
    """An IMAP server that answers a few messages and then hangs."""

    instances: list["_FakeIMAP"] = []

    def __init__(self, host, port, timeout=None):
        self.host, self.port, self.timeout = host, port, timeout
        self.fetched: list[bytes] = []
        self.logged_out = False
        self.fail_after = _FakeIMAP.fail_after
        self.ids = _FakeIMAP.ids
        _FakeIMAP.instances.append(self)

    def login(self, user, password):
        self.credentials = (user, password)

    def select(self, box):
        self.box = box

    def response(self, code):
        return code, [_FakeIMAP.uidvalidity]

    def uid(self, command, *args):
        return self.search(*args) if command == "SEARCH" else self.fetch(*args)

    def search(self, charset, criteria):
        return "OK", [b" ".join(self.ids)] if self.ids else [b""]

    def fetch(self, mid, parts):
        if self.fail_after is not None and len(self.fetched) >= self.fail_after:
            raise socket.timeout("The read operation timed out")
        self.fetched.append(mid)
        return "OK", [(b"1 (RFC822 {5}", b"MAIL-" + mid)]

    def logout(self):
        self.logged_out = True


@pytest.fixture(autouse=True)
def _fake_imap(monkeypatch):
    _FakeIMAP.instances = []
    _FakeIMAP.fail_after = None
    _FakeIMAP.uidvalidity = b"1"
    _FakeIMAP.ids = [str(i).encode() for i in range(1, 11)]
    monkeypatch.setattr("engine.inbound_poller.imaplib.IMAP4_SSL", _FakeIMAP)
    monkeypatch.delenv("IMAP_TIMEOUT_SECONDS", raising=False)
    monkeypatch.delenv("IMAP_FETCH_BUDGET_SECONDS", raising=False)
    yield


def _poller(monkeypatch) -> InboundEmailPoller:
    poller = InboundEmailPoller()
    monkeypatch.setattr(poller, "user", "advocate@billfixr.com")
    monkeypatch.setattr(poller, "password", "pw")
    return poller


class TestAHeavyMessageDoesNotCostUsTheRest:
    def test_what_was_read_before_the_timeout_is_kept(self, monkeypatch):
        # The actual fault. Three messages were in hand and the fourth
        # timed out, and all four were thrown away -- on every poll,
        # forever, because the same heavy message was always there.
        _FakeIMAP.fail_after = 3
        got = _poller(monkeypatch)._fetch_recent_raw_messages(10)
        assert len(got) == 3

    def test_the_newest_message_is_read_first(self, monkeypatch):
        # So a run that stops part-way still advances the thread rather
        # than re-reading the oldest mail in the box every time.
        _FakeIMAP.fail_after = 2
        got = _poller(monkeypatch)._fetch_recent_raw_messages(10)
        assert got == [b"MAIL-10", b"MAIL-9"]

    def test_a_timeout_on_the_first_message_is_not_an_exception(self, monkeypatch):
        _FakeIMAP.fail_after = 0
        assert _poller(monkeypatch)._fetch_recent_raw_messages(10) == []

    def test_the_connection_is_closed_even_after_a_timeout(self, monkeypatch):
        _FakeIMAP.fail_after = 1
        _poller(monkeypatch)._fetch_recent_raw_messages(10)
        assert _FakeIMAP.instances[0].logged_out is True

    def test_it_does_not_keep_reading_down_a_broken_socket(self, monkeypatch):
        # imaplib leaves the connection mid-response after a read
        # timeout, so the next command would read the tail of the last
        # reply. Stop, do not carry on.
        _FakeIMAP.fail_after = 2
        poller = _poller(monkeypatch)
        poller._fetch_recent_raw_messages(10)
        assert len(_FakeIMAP.instances[0].fetched) == 2

    def test_an_untroubled_inbox_is_read_whole(self, monkeypatch):
        got = _poller(monkeypatch)._fetch_recent_raw_messages(10)
        assert len(got) == 10

    def test_only_the_most_recent_are_asked_for(self, monkeypatch):
        got = _poller(monkeypatch)._fetch_recent_raw_messages(3)
        assert got == [b"MAIL-10", b"MAIL-9", b"MAIL-8"]


class TestTheFetchIsBoundedByTime:
    def test_a_spent_budget_stops_the_run_and_keeps_the_mail(self, monkeypatch):
        monkeypatch.setenv("IMAP_FETCH_BUDGET_SECONDS", "10")
        clock = iter([0.0, 0.0, 5.0, 11.0])
        monkeypatch.setattr("engine.inbound_poller.time.monotonic", lambda: next(clock))

        got = _poller(monkeypatch)._fetch_recent_raw_messages(10)

        # Two messages read, then the budget ran out -- kept, not lost.
        assert len(got) == 2

    def test_the_socket_timeout_is_no_longer_fifteen_seconds(self, monkeypatch):
        # Fifteen was the figure that could not carry a five-photo scan.
        _poller(monkeypatch)._fetch_recent_raw_messages(1)
        assert _FakeIMAP.instances[0].timeout >= 60

    def test_both_limits_can_be_retuned_without_a_deploy(self, monkeypatch):
        monkeypatch.setenv("IMAP_TIMEOUT_SECONDS", "120")
        _poller(monkeypatch)._fetch_recent_raw_messages(1)
        assert _FakeIMAP.instances[0].timeout == 120


class TestEnvSeconds:
    def test_it_reads_a_number(self):
        assert _env_seconds("NOPE", 30.0) == 30.0

    def test_nonsense_means_the_default_not_a_crash(self, monkeypatch):
        # A mistyped value must not take the mailbox down, which is the
        # fault this whole file is about.
        monkeypatch.setenv("X_SECS", "soon")
        assert _env_seconds("X_SECS", 30.0) == 30.0

    def test_blank_zero_and_negative_all_mean_the_default(self, monkeypatch):
        # Zero would give up instantly and a negative would be worse;
        # neither is a sane reading of "how long may this take".
        for value in ["", "0", "-5"]:
            monkeypatch.setenv("X_SECS", value)
            assert _env_seconds("X_SECS", 30.0) == 30.0, value

    def test_a_real_value_is_honoured(self, monkeypatch):
        monkeypatch.setenv("X_SECS", "7.5")
        assert _env_seconds("X_SECS", 30.0) == 7.5
class TestAFailedSyncSaysSo:
    """The half nobody could see.

    `/api/negotiations/sync-inbox` answered 200 "success", 0 processed,
    for a sync that had read nothing because the socket timed out. That
    is the same answer as an inbox with no new mail, so the one place a
    person could have looked reported all-clear through hours of total
    failure.
    """

    def _sync(self, monkeypatch):
        import asyncio

        from fastapi.testclient import TestClient

        from engine import inbound_poller as module
        from server import app

        poller = module.inbound_poller
        monkeypatch.setattr(poller, "is_configured", lambda: True)
        return TestClient(app), poller, asyncio

    def test_a_read_timeout_is_reported_as_an_error(self, monkeypatch):
        client, poller, _ = self._sync(monkeypatch)

        def boom(_n):
            raise socket.timeout("The read operation timed out")

        monkeypatch.setattr(poller, "_fetch_recent_raw_messages", boom)

        body = client.post("/api/negotiations/sync-inbox").json()

        assert body["status"] == "error"
        assert "timed out" in body["error"]
        assert body["new_messages_processed"] == 0

    def test_an_empty_inbox_is_still_a_success(self, monkeypatch):
        # The distinction the old answer could not make. "Nothing new"
        # and "could not look" must not read the same.
        client, poller, _ = self._sync(monkeypatch)
        monkeypatch.setattr(poller, "_fetch_recent_raw_messages", lambda _n: [])

        body = client.post("/api/negotiations/sync-inbox").json()

        assert body["status"] == "success"
        assert body["new_messages_processed"] == 0
        assert "error" not in body

    def test_a_later_clean_sync_clears_the_error(self, monkeypatch):
        # Otherwise one bad poll would mark the inbox broken forever.
        client, poller, _ = self._sync(monkeypatch)

        def boom(_n):
            raise socket.timeout("The read operation timed out")

        monkeypatch.setattr(poller, "_fetch_recent_raw_messages", boom)
        assert client.post("/api/negotiations/sync-inbox").json()["status"] == "error"

        monkeypatch.setattr(poller, "_fetch_recent_raw_messages", lambda _n: [])
        assert client.post("/api/negotiations/sync-inbox").json()["status"] == "success"
