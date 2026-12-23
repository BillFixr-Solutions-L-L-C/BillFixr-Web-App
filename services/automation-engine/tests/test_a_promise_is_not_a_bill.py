"""Charging for a bill that does not exist.

Reported 2026-12-21. The provider replied that they would send the new
bill shortly. The case moved straight to AWAITING_COMPLETION_FEE and the
client was told their corrected bill was ready and to pay the completion
fee to unlock it. There was no bill. What had been stored as the "revised
bill" was the sentence promising one.

Two faults, and the second is the worse of them:

1. `looks_like_revised_bill` answers "is this message ABOUT a revised
   bill", and it was being read as "has the revised bill arrived".
   REVISED_BILL_PATTERN matches any sentence containing
   revised/updated/corrected/new/itemized + bill/statement -- including a
   promise, and including our own letter quoted back in a reply tail.

2. `process_revised_bill` only ran `check_revised_bill` when a PDF was
   attached. A revised bill arriving in the body of an email -- which is
   how plenty of billing offices send one -- reached the customer with
   nothing verified at all: not the agreed figure, not the final balance,
   not the account number. The single path where we ask someone for money
   was the path with no check on it.

A bill is a document. The evidence has to be a document.
"""

import pytest

from engine.negotiator import looks_like_revised_bill, revised_bill_has_arrived


SETTLED = 1850.00
ACCOUNT = "IMG12345"


def arrived(text, *, category="GENERAL_INQUIRY", has_pdf=False, settled=SETTLED, account=ACCOUNT):
    return revised_bill_has_arrived(text, category, has_document=has_pdf, settled_amount=settled, expected_account=account)


class TestAPromiseIsNotABill:
    @pytest.mark.parametrize(
        "promise",
        [
            "We will send the revised bill shortly.",
            "Your corrected statement will be issued within 10 business days.",
            "A new bill is being prepared and will follow by post.",
            "Please allow 2-3 weeks for the updated statement to reach you.",
            "Our billing team is generating the revised itemized bill now.",
        ],
    )
    def test_a_message_promising_a_bill_is_not_the_bill(self, promise):
        # Every one of these matches REVISED_BILL_PATTERN, which is how
        # the reported case reached the payment screen.
        assert looks_like_revised_bill(promise, "GENERAL_INQUIRY") is True
        assert arrived(promise) is False

    def test_our_own_letter_quoted_back_is_not_a_bill(self):
        # Reply tails quote what we sent, and what we sent asks for a
        # revised bill by name.
        tail = (
            "Noted, thank you.\n\n"
            "> We therefore request a revised itemized bill reflecting the\n"
            "> adjustments set out above.\n"
        )
        assert looks_like_revised_bill(tail, "GENERAL_INQUIRY") is True
        assert arrived(tail) is False

    def test_a_refusal_that_mentions_the_bill_is_not_a_bill(self):
        refusal = "We will not be issuing a revised bill. The statement stands as sent."
        assert arrived(refusal, category="DISPUTE_REJECTED") is False


class TestABillThatIsActuallyHere:
    def test_a_pdf_attachment_is_the_bill(self):
        # The normal case, and the only one where the words do not matter:
        # the document is in hand and process_revised_bill reads it.
        assert arrived("See attached.", has_pdf=True) is True
        assert arrived("", has_pdf=True) is True

    def test_a_body_carrying_the_agreed_figure_is_the_bill(self):
        body = (
            "Revised statement for account IMG12345.\n"
            "Adjustments applied as agreed.\n"
            "Balance Due: $1,850.00\n"
        )
        assert arrived(body) is True

    def test_a_zero_balance_statement_is_the_bill(self):
        # Satisfaction in full is a revised bill even though the agreed
        # figure never appears on it.
        body = "Updated statement, account IMG12345. Balance Due: $0.00. Account settled."
        assert arrived(body) is True

    def test_the_classifier_calling_it_an_itemized_bill_is_still_not_enough_on_its_own(self):
        # ITEMIZED_BILL_PROVIDED satisfies looks_like_revised_bill, so if
        # the category alone were trusted a mistaken classification would
        # charge the customer.
        assert looks_like_revised_bill("We are working on it.", "ITEMIZED_BILL_PROVIDED") is True
        assert arrived("We are working on it.", category="ITEMIZED_BILL_PROVIDED") is False

    def test_a_figure_in_a_message_that_is_not_about_a_bill_is_not_a_bill(self):
        # The agreed amount gets repeated in ordinary correspondence --
        # "we confirm the agreed figure of $1,850.00" is an
        # acknowledgement, not a statement.
        assert arrived("We confirm the agreed figure of $1,850.00. Thank you.") is False


class TestTheFigureItChecks:
    def test_a_different_figure_is_not_the_agreed_bill(self):
        body = "Revised statement, account IMG12345. Balance Due: $2,400.00"
        assert arrived(body) is False

    def test_it_reads_the_amount_with_or_without_separators(self):
        assert arrived("Revised bill. Balance Due: $1850.00") is True
        assert arrived("Revised bill. Balance Due: $1,850.00") is True

    def test_a_case_with_no_agreed_figure_yet_is_not_satisfied_by_zero(self):
        # settled 0 would make `settled in amounts` true for any text
        # printing $0.00 -- and more dangerously, makes 0.0 the agreed
        # amount, so the fee would be computed against nothing.
        assert arrived("We will send the revised bill shortly.", settled=0.0) is False


# --- end to end, through the API the web app actually calls ------------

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


def settled_case(accepted=1850.00):
    started = client.post(
        "/api/negotiations/start",
        json={
            "audit_result": AUDIT,
            "initial_offer": accepted,
            "hospital_email": "billing@hospital.example",
            "commitment_paid": True,
            "commitment_payment_ref": "pi_commit_promise",
        },
    ).json()
    client.post(f"/api/negotiations/{started['id']}/accept", json={"accepted_amount": accepted})
    return started["id"]


class TestTheReportedCase:
    def test_a_promise_leaves_the_case_waiting_and_bills_nobody(self):
        neg_id = settled_case()
        resp = client.post(
            f"/api/negotiations/{neg_id}/reply/upload",
            data={"reply_type": "revised_bill", "reply_text": "We will send the revised bill shortly."},
        )
        assert resp.status_code == 200

        neg = client.get(f"/api/negotiations/{neg_id}").json()
        # Still waiting for it. SETTLEMENT_AGREED is where the promise
        # chase from #82 picks the case up after
        # `promised_revised_bill_days`, which is the flow that was asked
        # for: "if they accept then we move on till we receive the new bill".
        assert neg["status"] == "SETTLEMENT_AGREED"
        assert not neg["completion_fee"]
        assert neg["revised_bill_available"] is False

    def test_no_notice_tells_the_client_to_pay_for_a_bill_that_is_not_there(self):
        neg_id = settled_case()
        client.post(
            f"/api/negotiations/{neg_id}/reply/upload",
            data={"reply_type": "revised_bill", "reply_text": "A new bill is being prepared."},
        )
        notices = [
            m["content_markdown"]
            for m in client.get(f"/api/negotiations/{neg_id}").json()["messages"]
            if m["direction"] == "SYSTEM"
        ]
        assert not any("completion fee" in (n or "").lower() for n in notices), notices

    def test_the_real_bill_still_gets_through_and_asks_for_the_fee(self):
        # The fix must not stop the thing it is protecting.
        neg_id = settled_case()
        client.post(
            f"/api/negotiations/{neg_id}/reply/upload",
            data={
                "reply_type": "revised_bill",
                "reply_text": (
                    "Revised itemized statement\n"
                    "Account #: IMG12345\n"
                    "Balance Due: $1,850.00\n"
                ),
            },
        )
        neg = client.get(f"/api/negotiations/{neg_id}").json()
        assert neg["status"] == "AWAITING_COMPLETION_FEE"
        assert neg["completion_fee"] > 0

    def test_a_bill_showing_the_wrong_figure_is_sent_back_rather_than_billed(self):
        neg_id = settled_case()
        client.post(
            f"/api/negotiations/{neg_id}/reply/upload",
            data={
                "reply_type": "revised_bill",
                "reply_text": (
                    "Revised itemized statement\n"
                    "Account #: IMG12345\n"
                    "Balance Due: $3,900.00\n"
                ),
            },
        )
        neg = client.get(f"/api/negotiations/{neg_id}").json()
        assert neg["status"] != "AWAITING_COMPLETION_FEE"
        assert not neg["completion_fee"]
