"""Closing a reply that can never be matched.

Two QA replies recorded on 18 November had been seen 3,937 and 3,870
times by 18 December. The negotiations behind them were deleted with a
test account, so they could never match; nothing marks mail seen, so the
poller re-read them every run; and nothing in the product could say "yes,
we looked, there is nothing to do". /api/health reported
`unmatched_replies: 2` for a month, which is how a health field becomes
something people scroll past.
"""

import asyncio

import pytest
from fastapi import HTTPException

from database import NegotiationRepository


def _record(code="BFX-TEST-0001", msg_id="<a@example.com>", sender="billing@provider.example"):
    return NegotiationRepository.record_unmatched_reply(
        tracking_code=code, sender=sender, subject=f"Re: dispute [{code}]", message_id=msg_id
    )


def _resolve(message_key, reason=None):
    import server
    from server import ResolveUnmatchedRequest

    return asyncio.run(
        server.resolve_unmatched_reply(ResolveUnmatchedRequest(message_key=message_key, reason=reason))
    )


def test_the_count_can_come_back_down():
    """The whole point. Before this it could only ever go up."""
    _record(msg_id="<down@example.com>")
    before = NegotiationRepository.count_unmatched_replies()
    assert before >= 1

    result = _resolve("<down@example.com>", "QA fixture, negotiation deleted with the test account")

    assert result["remaining"] == before - 1
    assert NegotiationRepository.count_unmatched_replies() == before - 1


def test_a_resolved_reply_leaves_the_worklist_but_not_the_record():
    _record(msg_id="<history@example.com>")
    _resolve("<history@example.com>", "deliberate")

    open_rows = NegotiationRepository.list_unmatched_replies()
    assert all(r["message_key"] != "<history@example.com>" for r in open_rows)

    # Not a delete: what was dismissed, when and why is the only record
    # that the reply ever arrived.
    all_rows = NegotiationRepository.list_unmatched_replies(include_resolved=True)
    row = next(r for r in all_rows if r["message_key"] == "<history@example.com>")
    assert row["resolved_at"]
    assert row["resolved_reason"] == "deliberate"


def test_the_poller_does_not_drag_a_dismissed_reply_back():
    """The message stays in the mailbox, so the next sync sees it again."""
    _record(msg_id="<sticky@example.com>")
    _resolve("<sticky@example.com>")

    assert NegotiationRepository.is_unmatched_reply_resolved("<sticky@example.com>") is True
    assert NegotiationRepository.is_unmatched_reply_resolved("<never-seen@example.com>") is False


def test_an_unresolved_reply_is_still_reported():
    """Over-tightening this would hide the thing the table exists for."""
    _record(msg_id="<live@example.com>")
    assert NegotiationRepository.is_unmatched_reply_resolved("<live@example.com>") is False
    assert any(
        r["message_key"] == "<live@example.com>" for r in NegotiationRepository.list_unmatched_replies()
    )


def test_resolving_twice_is_refused_rather_than_silently_accepted():
    _record(msg_id="<twice@example.com>")
    _resolve("<twice@example.com>")

    with pytest.raises(HTTPException) as err:
        _resolve("<twice@example.com>")
    assert err.value.status_code == 404


def test_resolving_something_that_was_never_recorded_is_refused():
    with pytest.raises(HTTPException) as err:
        _resolve("<no-such-message@example.com>")
    assert err.value.status_code == 404


def test_a_reason_is_optional_but_always_stored():
    """A row with no reason at all reads as an accident rather than a
    decision when someone finds it months later."""
    _record(msg_id="<noreason@example.com>")
    _resolve("<noreason@example.com>")

    rows = NegotiationRepository.list_unmatched_replies(include_resolved=True)
    row = next(r for r in rows if r["message_key"] == "<noreason@example.com>")
    assert row["resolved_reason"] == "dismissed"


# --- the poller, not just the helper ----------------------------------
#
# The guard being present in the store is not the point; the poller
# calling it is. Nothing here marks mail seen, so a dismissed reply is
# still sitting in the inbox on the next sync.

from email.mime.text import MIMEText
from unittest.mock import patch

from engine.inbound_poller import InboundEmailPoller


def _reply_bytes(code, msg_id, sender="QA Billing <qa-provider@billfixr.example>"):
    m = MIMEText(f"We received your dispute for {code}.", "plain")
    m["From"] = sender
    m["Subject"] = f"Re: Formal Billing Dispute & Settlement Offer [{code}]"
    m["Message-ID"] = msg_id
    return m.as_bytes()


def _sync(poller, raw):
    with patch.object(poller, "is_configured", return_value=True), patch.object(
        poller, "_fetch_recent_raw_messages", return_value=raw
    ):
        return asyncio.run(poller.sync_inbound_emails())


def test_a_dismissed_reply_is_not_raised_again_by_the_next_poll():
    code = "BFX-POLL-0001"
    msg_id = "<poll-dismissed@example.com>"
    poller = InboundEmailPoller()

    # First sync: no negotiation for this code, so it lands on the worklist.
    _sync(poller, [_reply_bytes(code, msg_id)])
    assert any(r["message_key"] == msg_id for r in NegotiationRepository.list_unmatched_replies())

    _resolve(msg_id, "QA fixture")
    seen_when_resolved = next(
        r["times_seen"]
        for r in NegotiationRepository.list_unmatched_replies(include_resolved=True)
        if r["message_key"] == msg_id
    )

    # The mail is still in the inbox, so the next sync reads it again.
    _sync(poller, [_reply_bytes(code, msg_id)])

    assert not any(r["message_key"] == msg_id for r in NegotiationRepository.list_unmatched_replies()), (
        "a reply a person already judged must not come back onto the worklist"
    )
    row = next(
        r
        for r in NegotiationRepository.list_unmatched_replies(include_resolved=True)
        if r["message_key"] == msg_id
    )
    assert row["resolved_at"], "it must still be resolved"
    assert row["times_seen"] == seen_when_resolved, "and not re-counted on every poll"


def test_an_undismissed_reply_is_still_tracked_across_polls():
    """The guard must not swallow the live ones -- that is the whole
    reason the table exists."""
    code = "BFX-POLL-0002"
    msg_id = "<poll-live@example.com>"
    poller = InboundEmailPoller()

    _sync(poller, [_reply_bytes(code, msg_id)])
    _sync(poller, [_reply_bytes(code, msg_id)])

    row = next(r for r in NegotiationRepository.list_unmatched_replies() if r["message_key"] == msg_id)
    assert row["times_seen"] == 2


def test_the_cursor_exposes_what_this_module_asks_of_it():
    """Guards the SQLite/Postgres seam, not the feature.

    resolve_unmatched_reply tells "closed it" from "there was nothing
    open" by reading cursor.rowcount after a conditional UPDATE. The
    Postgres wrapper carries only the slice of the sqlite3 cursor API
    that happened to be in use, so rowcount was missing and the whole
    feature raised AttributeError on Postgres and passed on SQLite.

    Production runs Postgres. Without the Postgres CI job this would
    have been found there.
    """
    from database import get_connection

    conn = get_connection()
    try:
        cursor = conn.cursor()
        for attr in ("execute", "fetchone", "fetchall", "rowcount"):
            assert hasattr(cursor, attr), f"the cursor in use has no {attr}"
    finally:
        conn.close()
