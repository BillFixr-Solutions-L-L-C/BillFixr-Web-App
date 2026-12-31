"""A provider who just reissues a lower bill never agreed a figure.

Asked for on 2026-12-24: "to make the payment the itemised should also
work like the new bill".

Until now the completion fee was a share of (what they owed) minus (what
WE settled at), and `settled_amount` is the number our own negotiation
arrived at. A billing office that simply sends a corrected statement
produces no such number -- it stays null -- so wiring that document into
the fee path read the saving as the ENTIRE balance and the fee as a
fifth of the whole bill. On a $2,000 account that is $400 charged for a
statement that may have reduced nothing.

So the figure now comes off the document, and the point of
`read_unagreed_balance` is knowing when it cannot be trusted to. A fee
charged on a misread number is worse than no fee at all: the customer
finds out before we do. Confident readings price themselves and raise the
fee; everything else asks a person. Since 2026-12-29 a bill we could not
price is withheld while they answer, not left free.

The fee is still a share of the REDUCTION and never of the bill -- see
docs/FEES.md and TestTheFeeIsOnTheReductionOnly, which checks the
arithmetic against every wrong answer it could have given.
"""

from __future__ import annotations

import asyncio
import io

import pypdf
import pytest
from fastapi.testclient import TestClient

from database import NegotiationRepository
from engine import negotiator as negotiator_module
from engine.inbound_poller import collect_readable_attachments
from engine.payments import COMPLETION_FEE_RATE
from engine.revised_bill import (
    CONFLICTING,
    HIGHER,
    NO_BASELINE,
    NO_REDUCTION,
    UNREADABLE,
    read_unagreed_balance,
)
from server import app

client = TestClient(app)

ACCOUNT = "REISSUE-1"
ORIGINAL = 2000.00


def _bill_pdf(text: str) -> bytes:
    """A PDF with a real extractable text layer (a /Font is required)."""
    from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

    writer = pypdf.PdfWriter()
    writer.add_blank_page(width=400, height=300)
    page = writer.pages[0]
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    page[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font)})}
    )
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 12 Tf 20 200 Td (" + text.encode("ascii") + b") Tj ET")
    page[NameObject("/Contents")] = writer._add_object(stream)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")


def _negotiation() -> dict:
    audit = {
        "provider_name": "Test Hospital",
        "patient_name": "Test Patient",
        "account_number": ACCOUNT,
        "total_billed": ORIGINAL,
        "patient_due": ORIGINAL,
        "issues": [],
    }
    started = client.post(
        "/api/negotiations/start",
        json={
            "audit_result": audit,
            "initial_offer": 600.0,
            "dispute_letter": "",
            "hospital_email": "billing@riverside-demo.test",
            "commitment_paid": True,
        },
    ).json()
    # A live dispute: the provider has replied, nothing has been agreed.
    NegotiationRepository.update_fields(
        started["id"], status="ITEMIZED_BILL_RECEIVED", original_balance_due=ORIGINAL
    )
    return NegotiationRepository.get_negotiation(started["id"])


def _deliver(neg: dict, body: str, pdf_text: str | None = None) -> dict:
    """What the poller does: collect the attachment, then hand it over."""
    from email.message import EmailMessage

    msg = EmailMessage()
    msg["From"] = "billing@provider.example"
    msg["Subject"] = "Re: Formal Billing Dispute"
    msg.set_content(body)
    if pdf_text is not None:
        msg.add_attachment(
            _bill_pdf(pdf_text), maintype="application", subtype="pdf", filename="revised.pdf"
        )
    attachments, _ = collect_readable_attachments(msg)
    service = negotiator_module.NegotiationService(api_key="")
    asyncio.run(
        service.analyze_hospital_response(
            negotiation_id=neg["id"],
            hospital_message_text=body,
            sender_email="billing@riverside-demo.test",
            subject=f"Re: Formal Billing Dispute [{neg['tracking_code']}]",
            attachments=attachments,
        )
    )
    return NegotiationRepository.get_negotiation(neg["id"])


def _inbound(neg_id: str) -> list[dict]:
    stored = NegotiationRepository.get_negotiation(neg_id)
    return [m for m in stored["messages"] if m["direction"] == "INBOUND"]


# --- the reader, on its own -----------------------------------------------


class TestWhatCountsAsAFigureWeCanCharge:
    def test_one_labelled_balance_below_the_original_is_confident(self):
        got = read_unagreed_balance("Revised statement. Balance due: $500.00", 2000.0)
        assert got == {"balance": 500.0, "saving": 1500.0, "confident": True, "reason": None}

    def test_a_bare_number_is_not_a_balance(self):
        # On a statement an unlabelled figure could be a line item, a
        # prior payment or a date. Charging on one is a guess.
        got = read_unagreed_balance("Thank you. 500.00", 2000.0)
        assert got["confident"] is False
        assert got["reason"] == UNREADABLE

    def test_two_different_final_balances_are_not_confident(self):
        # Either we misread it or it covers more than this account.
        # Picking one would be a coin toss with the customer's money.
        got = read_unagreed_balance("Amount due: $500.00 ... Balance due: $750.00", 2000.0)
        assert got["confident"] is False
        assert got["reason"] == CONFLICTING

    def test_the_same_balance_twice_is_still_one_figure(self):
        got = read_unagreed_balance("Balance due: $500.00. Total due: $500.00", 2000.0)
        assert got["confident"] is True
        assert got["balance"] == 500.0

    def test_the_same_balance_as_before_is_no_reduction(self):
        # A provider may reissue an unchanged balance. There is nothing
        # to take a share of, so there is no fee -- and this is an
        # answer, not a failure.
        got = read_unagreed_balance("Balance due: $2,000.00", 2000.0)
        assert got == {"balance": 2000.0, "saving": 0.0, "confident": False, "reason": NO_REDUCTION}

    def test_asking_for_more_is_never_a_fee(self):
        got = read_unagreed_balance("Balance due: $2,500.00", 2000.0)
        assert got["confident"] is False
        assert got["reason"] == HIGHER

    def test_no_baseline_means_nothing_to_measure_against(self):
        for baseline in [None, 0, 0.0, "", "nonsense"]:
            got = read_unagreed_balance("Balance due: $500.00", baseline)
            assert got["confident"] is False, baseline
            assert got["reason"] == NO_BASELINE, baseline

    def test_a_zero_balance_is_the_largest_possible_reduction(self):
        got = read_unagreed_balance("Balance due: $0.00", 2000.0)
        assert got["confident"] is True
        assert got["saving"] == 2000.0

    def test_thousands_separators_are_read_as_one_number(self):
        # "$1,250.00" must not become 1.00 or 250.00. A separator
        # misread here is a fee out by a factor of a thousand.
        got = read_unagreed_balance("Balance due: $1,250.00", 2000.0)
        assert got["balance"] == 1250.0
        assert got["saving"] == 750.0

    def test_empty_text_is_unreadable_not_free(self):
        for text in ["", None]:
            assert read_unagreed_balance(text, 2000.0)["reason"] == UNREADABLE


# --- the fee ---------------------------------------------------------------


class TestTheFeeIsOnTheReductionOnly:
    def test_the_bill_prices_itself_and_the_fee_is_a_share_of_the_saving(self):
        neg = _negotiation()

        after = _deliver(
            neg,
            "Please find the corrected statement attached.",
            "Corrected statement. Balance due 500.00 for account REISSUE-1.",
        )

        assert after["settled_amount"] == 500.0
        assert after["status"] == "AWAITING_COMPLETION_FEE"
        assert after["completion_fee"] == pytest.approx(round(1500.0 * COMPLETION_FEE_RATE, 2))

    def test_it_is_not_a_share_of_the_bill_or_of_the_balance(self):
        # The three wrong answers, named. 20% of the whole $2,000 is the
        # one that wiring this straight into the old path would have
        # produced, and 20% of the $500 still owed is what Figma says.
        neg = _negotiation()

        after = _deliver(
            neg,
            "Corrected statement attached.",
            "Corrected statement. Balance due 500.00 for account REISSUE-1.",
        )

        fee = after["completion_fee"]
        assert fee == pytest.approx(300.0)
        assert fee != pytest.approx(400.0)  # a share of the original bill
        assert fee != pytest.approx(100.0)  # a share of the corrected bill
        assert fee < 1500.0  # never more than the saving itself

    def test_a_reissued_bill_that_saves_nothing_is_never_charged_for(self):
        neg = _negotiation()

        after = _deliver(
            neg,
            "Statement attached.",
            "Statement. Balance due 2000.00 for account REISSUE-1.",
        )

        assert not after.get("completion_fee")
        assert after["status"] != "AWAITING_COMPLETION_FEE"


# --- when we cannot price it ----------------------------------------------


class TestAnUnpricedBillIsNeverChargedAndIsFlagged:
    @pytest.mark.parametrize(
        "pdf_text",
        [
            "Statement attached for your records, account REISSUE-1.",   # unreadable
            "Amount due 500.00 and balance due 750.00, account REISSUE-1.",  # conflicting
            "Statement. Balance due 2000.00 for account REISSUE-1.",      # no reduction
            "Statement. Balance due 2500.00 for account REISSUE-1.",      # higher
        ],
    )
    def test_nothing_is_charged(self, pdf_text):
        neg = _negotiation()

        after = _deliver(neg, "Statement attached.", pdf_text)

        assert after["status"] != "AWAITING_COMPLETION_FEE"
        assert not after.get("completion_fee")
        assert not after.get("completion_paid")

    @pytest.mark.parametrize(
        "pdf_text",
        [
            "Statement attached for your records, account REISSUE-1.",
            "Amount due 500.00 and balance due 750.00, account REISSUE-1.",
            "Statement. Balance due 2000.00 for account REISSUE-1.",
        ],
    )
    def test_the_file_is_kept_on_the_reply(self, pdf_text):
        # Kept either way. Whether it can be opened is a separate question,
        # answered in test_a_photographed_bill_is_read_and_withheld.py.
        neg = _negotiation()
        _deliver(neg, "Statement attached.", pdf_text)

        messages = _inbound(neg["id"])
        assert [len(m["attachments"]) for m in messages] == [1]

    def test_a_bill_that_asks_for_more_can_be_opened_for_nothing(self):
        # The same balance is the old bill again, and is countered instead:
        # test_the_old_bill_sent_back_is_countered.py.
        neg = _negotiation()
        _deliver(neg, "Statement attached.", "Statement. Balance due 2500.00 for account REISSUE-1.")
        message = _inbound(neg["id"])[0]

        r = client.get(
            f"/api/negotiations/{neg['id']}/messages/{message['id']}/attachments/0"
        )

        assert r.status_code == 200
        assert r.content.startswith(b"%PDF-")

    def test_it_is_put_in_front_of_a_person(self):
        neg = _negotiation()
        after = _deliver(neg, "Statement attached.", "Statement, account REISSUE-1.")
        assert after.get("escalated_at")
        assert "could not price" in (after.get("escalated_reason") or "")

    def test_the_customer_is_told_rather_than_left_in_silence(self):
        # Silence above a document the provider had sent is the whole of
        # the 2026-12-23 report.
        neg = _negotiation()
        _deliver(neg, "Statement attached.", "Statement, account REISSUE-1.")

        notices = [
            m for m in NegotiationRepository.get_negotiation(neg["id"])["messages"]
            if m["direction"] == "SYSTEM"
        ]
        assert any("provider sent a bill" in (m["subject"] or "").lower() for m in notices)


# --- the paywall ------------------------------------------------------------


class TestTheFeeStillWithholdsWhatItBuys:
    def _priced(self) -> tuple[dict, list[dict]]:
        neg = _negotiation()
        after = _deliver(
            neg,
            "Corrected statement attached.",
            "Corrected statement. Balance due 500.00 for account REISSUE-1.",
        )
        return after, _inbound(neg["id"])

    def test_the_priced_bill_is_not_also_free_on_the_message(self):
        # The moment this document sets a fee it becomes the thing the
        # fee buys, so it must leave the free route -- otherwise the
        # paywall is a formality.
        _, messages = self._priced()
        assert [m["attachments"] for m in messages] == [[]]

    def test_the_ungated_route_cannot_serve_it(self):
        neg, messages = self._priced()
        r = client.get(
            f"/api/negotiations/{neg['id']}/messages/{messages[0]['id']}/attachments/0"
        )
        assert r.status_code == 404

    def test_its_text_is_not_left_in_the_thread(self):
        _, messages = self._priced()
        assert messages[0]["content_markdown"] == negotiator_module.REVISED_BILL_PLACEHOLDER

    def test_it_is_withheld_but_not_lost(self):
        neg, _ = self._priced()
        assert neg["revised_bill_available"] is True
        assert neg["completion_paid"] is False
        assert neg["revised_bill_markdown"] is None


# --- what did not change ----------------------------------------------------


class TestTheAgreedPathIsUntouched:
    def test_a_settled_case_still_uses_the_figure_we_agreed(self):
        # Not the one on the document. Where we negotiated a number, that
        # number governs -- this branch must not start re-reading bills
        # and quietly moving agreed settlements.
        neg = _negotiation()
        NegotiationRepository.update_fields(
            neg["id"], status="SETTLEMENT_AGREED", settled_amount=400.0, current_offer=400.0
        )
        neg = NegotiationRepository.get_negotiation(neg["id"])

        after = _deliver(
            neg,
            "Corrected statement attached.",
            "Corrected statement. Balance due 400.00 for account REISSUE-1.",
        )

        assert after["settled_amount"] == 400.0
        assert after["status"] == "AWAITING_COMPLETION_FEE"

    def test_a_document_cannot_overrule_a_figure_we_negotiated(self):
        # Where we agreed a number, that number governs. A statement
        # arriving with a DIFFERENT balance is a bill that does not match
        # the settlement, which has always meant asking the provider to
        # correct it -- not quietly re-pricing the case to whatever the
        # document happens to say.
        neg = _negotiation()
        NegotiationRepository.update_fields(
            neg["id"], status="SETTLEMENT_AGREED", settled_amount=400.0, current_offer=400.0
        )
        neg = NegotiationRepository.get_negotiation(neg["id"])

        after = _deliver(
            neg,
            "Corrected statement attached.",
            "Corrected statement. Balance due 500.00 for account REISSUE-1.",
        )

        assert after["settled_amount"] == 400.0
        assert after["status"] != "AWAITING_COMPLETION_FEE"
        assert not after.get("completion_fee")

    def test_a_promise_with_no_document_still_charges_nobody(self):
        # The ca38e385 fault. Words are not a bill, and reading the
        # balance off a document cannot resurrect a case where there is
        # no document at all.
        neg = _negotiation()

        after = _deliver(neg, "The revised bill will be sent to you shortly. Balance due 500.00")

        assert after["status"] != "AWAITING_COMPLETION_FEE"
        assert not after.get("completion_fee")
        assert not after.get("settled_amount")


class TestTheScanIsOnlyReadOnce:
    def test_the_vision_model_is_not_called_twice_for_one_bill(self, monkeypatch):
        # The decision needs the bill's text, and so does the check that
        # follows it. Reading it twice would double the cost of every
        # photographed statement a billing office sends.
        calls = []
        real = negotiator_module.read_attachment

        async def counted(content, filename, media_type=None):
            calls.append(filename)
            return await real(content, filename, media_type)

        monkeypatch.setattr(negotiator_module, "read_attachment", counted)

        neg = _negotiation()
        _deliver(
            neg,
            "Corrected statement attached.",
            "Corrected statement. Balance due 500.00 for account REISSUE-1.",
        )

        assert len(calls) == 1
