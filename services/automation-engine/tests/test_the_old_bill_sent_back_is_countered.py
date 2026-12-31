"""The old bill sent back is not a new bill.

Asked for 2026-12-31: when the provider returns the bill we are already
disputing, it should not go on the case. The client is told, we counter,
and they can read the letter. Only a bill that really is new goes on.

Until then such a bill was released to the client for free, which on case
f627d2dc sat beside a "Pay to open" for the very same pages.
"""

from __future__ import annotations

import pytest

from database import NegotiationRepository
from engine.email_dispatcher import email_dispatcher
from engine.negotiator import MAX_REPEAT_BILL_COUNTERS
from engine.revised_bill import read_unagreed_balance, repeats_the_old_bill, vision_reading_as_text
from tests.test_a_photographed_bill_is_read_and_withheld import (  # noqa: F401
    ORIGINAL,
    PAGES,
    _deliver,
    _fetch,
    _negotiation,
    _offline,
    _photo,
    _price,
    _reply,
    vision,
)

ORIGINAL_DATE = "2026-04-10"


def _letters(neg: dict) -> list[dict]:
    messages = NegotiationRepository.get_negotiation(neg["id"])["messages"]
    return [m for m in messages if (m.get("analysis") or {}).get("event") == "REPEAT_BILL_COUNTERED"]


def _notices(neg: dict) -> str:
    messages = NegotiationRepository.get_negotiation(neg["id"])["messages"]
    return " ".join(m["content_markdown"] for m in messages if m["direction"] == "SYSTEM")


def _send_old_bill(vision, neg=None, body="The new bill is attached below") -> dict:  # noqa: F811
    vision.reading = {"patient_due": ORIGINAL}
    return _deliver(neg or _negotiation(), [_photo(p) for p in PAGES], body)


class TestTheOldBillSentBack:
    def test_we_counter_and_say_so(self, vision):  # noqa: F811
        neg = _send_old_bill(vision)

        (letter,) = _letters(neg)
        assert letter["direction"] == "OUTBOUND" and letter["status"] == "SENT"
        assert "$428.53" in letter["content_markdown"]
        assert "$128.56 remains open" in letter["content_markdown"]
        assert neg["status"] == "COUNTER_OFFER_SENT"
        assert "same balance as before" in _notices(neg)
        assert "nothing to pay" in _notices(neg)

    def test_it_is_not_put_on_the_case(self, vision):  # noqa: F811
        neg = _send_old_bill(vision)

        assert neg["revised_bill_available"] is False
        assert not neg["completion_fee"]
        assert _reply(neg)["analysis"]["repeat_bill"] is True
        assert _fetch(neg).status_code == 402
        assert _fetch(neg, staff=True).status_code == 200

    def test_a_new_bill_after_it_goes_on_as_usual(self, vision):  # noqa: F811
        neg = _send_old_bill(vision)
        vision.reading = {"patient_due": 300.0}
        after = _deliver(neg, [_photo("corrected.jpg")])

        assert after["status"] == "AWAITING_COMPLETION_FEE"
        assert after["revised_bill_available"] is True
        assert len(_letters(neg)) == 1

    def test_we_do_not_answer_for_ever(self, vision):  # noqa: F811
        neg = _negotiation()
        for _ in range(MAX_REPEAT_BILL_COUNTERS + 2):
            _send_old_bill(vision, neg)
        after = NegotiationRepository.get_negotiation(neg["id"])

        assert len(_letters(neg)) == MAX_REPEAT_BILL_COUNTERS
        assert "too many times" in after["escalated_reason"]

    def test_with_autopilot_off_a_person_takes_it(self, vision):  # noqa: F811
        neg = _negotiation()
        NegotiationRepository.toggle_auto_pilot(neg["id"], False)
        after = _send_old_bill(vision, neg)

        assert _letters(neg) == []
        assert after["escalated_at"]
        assert "member of our team" in _notices(neg)
        assert "written back" not in _notices(neg)

    def test_a_letter_that_fails_is_not_claimed(self, vision, monkeypatch):  # noqa: F811
        neg = _negotiation()

        def _fail(**_):
            raise RuntimeError("mail host down")

        monkeypatch.setattr(email_dispatcher, "dispatch_dispute_packet", _fail)
        after = _send_old_bill(vision, neg)

        assert _letters(neg) == []
        assert "could not be sent" in after["escalated_reason"]
        assert "written back" not in _notices(neg)

    def test_a_bill_nobody_could_read_is_still_held_for_a_person(self, vision):  # noqa: F811
        neg = _deliver(_negotiation(), [_photo(p) for p in PAGES])
        assert _letters(neg) == []
        assert not _reply(neg)["analysis"].get("repeat_bill")
        assert "nothing to pay yet" in _notices(neg)


class TestAPersonSaysItIsTheOldBill:
    def test_the_original_balance_counters_it(self, vision):  # noqa: F811
        neg = _deliver(_negotiation(), [_photo(p) for p in PAGES])
        result = _price(neg, ORIGINAL).json()

        assert result["outcome"] == "repeat"
        assert len(_letters(neg)) == 1
        assert _fetch(neg).status_code == 402
        assert _reply(neg)["analysis"]["repeat_bill"] is True

    def test_saying_it_twice_sends_one_letter(self, vision):  # noqa: F811
        neg = _deliver(_negotiation(), [_photo(p) for p in PAGES])
        _price(neg, ORIGINAL)
        assert _price(neg, ORIGINAL).json()["outcome"] == "repeat"
        assert len(_letters(neg)) == 1

    def test_a_person_can_correct_the_machine(self, vision):  # noqa: F811
        neg = _send_old_bill(vision)
        result = _price(neg, 300.0).json()

        assert result["outcome"] == "priced"
        assert result["negotiation"]["revised_bill_available"] is True
        assert _reply(neg)["analysis"]["repeat_bill"] is False


class TestRecognisingIt:
    def _same(self, text: str) -> bool:
        return repeats_the_old_bill(text, read_unagreed_balance(text, ORIGINAL), ORIGINAL, ORIGINAL_DATE)

    @pytest.mark.parametrize("date", ["2026-04-10", "4/10/2026", "04/10/26", "April 10, 2026"])
    def test_same_date_and_balance_when_its_totals_do_not_add_up(self, date):
        text = vision_reading_as_text(
            {"statement_date": date, "total_billed": 1818.13, "insurance_paid": 100, "patient_due": ORIGINAL}
        )
        assert read_unagreed_balance(text, ORIGINAL)["reason"] == "unreadable"
        assert self._same(text)

    def test_the_unconfirmed_figure_never_prices_a_bill(self):
        text = vision_reading_as_text({"total_billed": 1000, "insurance_paid": 400, "patient_due": 300})
        assert read_unagreed_balance(text, ORIGINAL)["balance"] is None
        assert not self._same(text)

    @pytest.mark.parametrize(
        "text",
        [
            "Statement date: 2026-04-10",
            "Statement date: 2026-12-20\nBalance due: $428.53\nAmount due: $500.00",
            "Statement date: 2026-04-10\nBalance due: $428.53\nNew balance: $300.00",
            "Balance due: $428.53\nAmount due: $500.00",
        ],
    )
    def test_anything_less_certain_is_left_to_a_person(self, text):
        assert not self._same(text)
