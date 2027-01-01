"""Reading the mailbox must not stop the service answering.

A client paid on 2026-12-31 and opening the bill said "The negotiation
service is unavailable". Every poll downloaded the latest fifty messages
again and worked through them on the event loop, so nothing else was
answered for over a minute in every one and a half.
"""

import asyncio
import threading
from email.message import EmailMessage

import pytest

import server
from engine.inbound_poller import InboundEmailPoller
from engine.negotiator import NegotiationRepository
from tests.test_a_promise_deserves_an_answer import _make


class Mailbox:
    mail: dict[bytes, bytes] = {}
    downloaded: list[bytes] = []
    uidvalidity = b"1"

    def __init__(self, *_a, **_k):
        pass

    def login(self, *_a):
        pass

    def select(self, _box):
        pass

    def logout(self):
        pass

    def response(self, code):
        return code, [Mailbox.uidvalidity]

    def uid(self, command, *args):
        if command == "SEARCH":
            return "OK", [b" ".join(Mailbox.mail)]
        Mailbox.downloaded.append(args[0])
        return "OK", [(b"x", Mailbox.mail[args[0]])]


def _mail(code, text, sender="billing@hospital.test", files=()):
    msg = EmailMessage()
    msg["From"], msg["Subject"] = sender, f"RE: Dispute [{code}]"
    msg["Message-ID"] = f"<{abs(hash(text))}@hospital.test>"
    msg.set_content(text)
    for name in files:
        msg.add_attachment(b"jpeg", maintype="image", subtype="jpeg", filename=name)
    return msg.as_bytes()


@pytest.fixture
def poller(monkeypatch):
    Mailbox.mail, Mailbox.downloaded, Mailbox.uidvalidity = {}, [], b"1"
    monkeypatch.setattr("engine.inbound_poller.imaplib.IMAP4_SSL", Mailbox)
    p = InboundEmailPoller()
    monkeypatch.setattr(p, "is_configured", lambda: True)
    p.seen = []

    async def analyse(**kw):
        p.seen.append(kw["hospital_message_text"])
        NegotiationRepository.add_message(
            kw["negotiation_id"], "INBOUND", kw["sender_email"], "us", kw["subject"],
            kw["hospital_message_text"], message_id_header=kw["inbound_message_id"],
        )
        return {}

    monkeypatch.setattr(p.negotiation_service, "analyze_hospital_response", analyse)
    return p


def _poll(p):
    Mailbox.downloaded = []
    asyncio.run(p.sync_inbound_emails())
    assert p.last_sync_error is None
    return Mailbox.downloaded


def test_mail_already_dealt_with_is_not_downloaded_again(poller):
    code = _make()["tracking_code"]
    Mailbox.mail = {b"1": _mail(code, "We are looking into it."), b"2": _mail("none", "A newsletter.")}

    assert _poll(poller) == [b"2", b"1"]
    # Once more to see that it is on the record, and then never again.
    assert _poll(poller) == [b"1"]
    assert _poll(poller) == []

    Mailbox.mail[b"3"] = _mail(code, "Here is our answer.")
    assert _poll(poller) == [b"3"]
    assert poller.seen == ["We are looking into it.", "Here is our answer."]


def test_a_rebuilt_mailbox_is_read_afresh(poller):
    Mailbox.mail = {b"1": _mail("none", "A newsletter.")}
    _poll(poller)
    Mailbox.uidvalidity = b"2"
    Mailbox.mail = {b"1": _mail(_make()["tracking_code"], "A reply under a reused number.")}

    _poll(poller)
    assert poller.seen == ["A reply under a reused number."]


def test_a_reply_that_could_not_be_processed_is_tried_again(poller, monkeypatch):
    Mailbox.mail = {b"1": _mail(_make()["tracking_code"], "Our answer.")}
    works = poller.negotiation_service.analyze_hospital_response

    async def fails(**_kw):
        raise RuntimeError("model down")

    monkeypatch.setattr(poller.negotiation_service, "analyze_hospital_response", fails)
    asyncio.run(poller.sync_inbound_emails())
    assert poller.last_sync_error

    monkeypatch.setattr(poller.negotiation_service, "analyze_hospital_response", works)
    _poll(poller)
    assert poller.seen == ["Our answer."]


def test_files_that_could_not_be_stored_are_tried_again(poller, monkeypatch):
    neg = _make()
    Mailbox.mail = {b"1": _mail(neg["tracking_code"], "Attached.", files=["page.jpg"])}
    _poll(poller)
    store = NegotiationRepository.backfill_message_attachments

    def fails(*_a, **_k):
        raise RuntimeError("database down")

    monkeypatch.setattr(NegotiationRepository, "backfill_message_attachments", staticmethod(fails))
    _poll(poller)
    monkeypatch.setattr(NegotiationRepository, "backfill_message_attachments", staticmethod(store))
    assert _poll(poller) == [b"1"]
    assert NegotiationRepository.get_negotiation(neg["id"])["messages"][-1]["attachments"]


def _threads_loading(monkeypatch):
    used = []
    load = NegotiationRepository.get_negotiation

    def spy(key):
        used.append(threading.current_thread())
        return load(key)

    monkeypatch.setattr(NegotiationRepository, "get_negotiation", staticmethod(spy))
    return used


def test_mail_is_worked_through_off_the_event_loop(poller, monkeypatch):
    Mailbox.mail = {b"1": _mail(_make()["tracking_code"], "Hello.")}
    used = _threads_loading(monkeypatch)
    _poll(poller)
    assert used and threading.main_thread() not in used


def test_the_follow_up_sweep_loads_cases_off_the_event_loop(monkeypatch):
    _make()
    monkeypatch.setattr(server, "_cadence_due", lambda _neg: False)
    used = _threads_loading(monkeypatch)
    asyncio.run(server.autopilot_pass())
    assert used and threading.main_thread() not in used
