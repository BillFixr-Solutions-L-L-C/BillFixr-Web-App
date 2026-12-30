"""A photographed bill is read whole, and is not given away when it is not.

Reported 2026-12-29: "it is not uploading on the new bill and when i click
on itemized it shows the file when the client have not made the payment".

Three live cases had the same shape. The provider wrote "the new bill is
attached" and attached five JPEGs, one per page. Two faults met there:

  - only the first file was read, and the vision model's answer was JSON
    that no balance pattern could match, so no photographed bill could
    ever be priced and none ever became the "New Bill";
  - a bill we could not price was left free to open, so the customer
    could read the corrected bill without paying for it.
"""

from __future__ import annotations

import asyncio
import base64
import io

import pypdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image

import database
from database import NegotiationRepository
from engine import negotiator as negotiator_module
from engine import revised_bill as revised_bill_module
from engine.payments import completion_fee
from engine.revised_bill import (
    check_revised_bill,
    combine_documents,
    in_page_order,
    read_unagreed_balance,
    vision_reading_as_text,
)
from server import app

client = TestClient(app)

ORIGINAL = 428.53
# As the provider's mail client really ordered them on case 545ad745.
PAGES = ["1001281047.jpg", "1001281044.jpg", "1001281045.jpg", "1001281046.jpg", "1001281048.jpg"]


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")


@pytest.fixture
def vision(monkeypatch):
    """Stands in for the vision model: records its files, returns `reading`."""

    class Vision:
        calls: list = []
        reading: dict = {}

    state = Vision()
    state.calls = []

    async def _read(files, fallback=""):
        state.calls.append([name for _, name in files])
        return vision_reading_as_text(state.reading) or fallback

    monkeypatch.setattr(revised_bill_module, "_read_files_with_vision", _read)
    return state


def _photo(name: str, width: int = 60) -> dict:
    out = io.BytesIO()
    Image.new("RGB", (width, 80), "white").save(out, format="JPEG")
    return {"filename": name, "content": out.getvalue(), "media_type": "image/jpeg", "kind": "image"}


def _negotiation() -> dict:
    started = client.post(
        "/api/negotiations/start",
        json={
            "audit_result": {
                "provider_name": "Test Hospital",
                "patient_name": "Test Patient",
                "account_number": "PHOTO-1",
                "total_billed": ORIGINAL,
                "patient_due": ORIGINAL,
                "issues": [],
            },
            "initial_offer": 128.56,
            "dispute_letter": "",
            "hospital_email": "billing@riverside-demo.test",
            "commitment_paid": True,
        },
    ).json()
    NegotiationRepository.update_fields(started["id"], status="IN_REVIEW", original_balance_due=ORIGINAL)
    return NegotiationRepository.get_negotiation(started["id"])


def _deliver(neg: dict, attachments: list[dict], body: str = "The new bill is attached below") -> dict:
    asyncio.run(
        negotiator_module.NegotiationService(api_key="").analyze_hospital_response(
            negotiation_id=neg["id"],
            hospital_message_text=body,
            sender_email="billing@riverside-demo.test",
            attachments=attachments,
        )
    )
    return NegotiationRepository.get_negotiation(neg["id"])


def _reply(neg: dict) -> dict:
    return [m for m in NegotiationRepository.get_negotiation(neg["id"])["messages"] if m["direction"] == "INBOUND"][-1]


def _fetch(neg: dict, index: int = 0, staff: bool = False):
    url = f"/api/negotiations/{neg['id']}/messages/{_reply(neg)['id']}/attachments/{index}"
    return client.get(url + ("/staff" if staff else ""))


def _price(neg: dict, balance: float | None = None):
    return client.post(f"/api/negotiations/{neg['id']}/held-bill/price", json={"balance": balance})


class TestTheVisionReadingCanBePriced:
    def test_a_balance_the_model_read_is_a_balance_we_can_use(self):
        text = vision_reading_as_text({"total_billed": 300, "patient_due": 300.0})
        assert read_unagreed_balance(text, ORIGINAL)["balance"] == 300.0

    def test_an_agreed_figure_is_found_on_a_scan(self):
        # The settled path looks for two decimal places, and JSON has one.
        assert check_revised_bill(vision_reading_as_text({"patient_due": 300.0}), 300.0)["passed"]

    def test_a_zero_is_not_found_rather_than_nothing_owed(self):
        # 0.0 is the schema's default. Believing it charges a share of
        # the whole bill.
        text = vision_reading_as_text({"total_billed": 428.53, "patient_due": 0.0})
        assert read_unagreed_balance(text, ORIGINAL)["confident"] is False

    def test_a_balance_its_own_totals_contradict_is_not_used(self):
        text = vision_reading_as_text({"total_billed": 1000, "insurance_paid": 400, "patient_due": 300})
        assert read_unagreed_balance(text, 2000.0)["confident"] is False


class TestPhotosSentToTheWebhook:
    """The other door into the engine. It took PDFs alone, so three photos of
    a corrected bill became a reply with nothing attached (live, 2026-12-30)."""

    def _post(self, neg: dict, files: list[dict]):
        return client.post(
            "/api/webhooks/inbound-email",
            json={
                "from": "billing@riverside-demo.test",
                "subject": f"RE: Dispute [{neg['tracking_code']}]",
                "text": "The new bill is attached below",
                "attachments": files,
            },
        )

    def test_they_price_the_bill_as_emailed_photos_do(self, vision):
        vision.reading = {"total_billed": 300.0, "patient_due": 300.0}
        neg = _negotiation()
        sent = self._post(
            neg,
            [
                {
                    "filename": p,
                    "content_type": f'image/jpeg; name="{p}"',
                    "content": base64.b64encode(_photo(p)["content"]).decode(),
                }
                for p in PAGES
            ],
        )
        assert sent.json()["status"] == "processed"
        after = NegotiationRepository.get_negotiation(neg["id"])
        assert [sorted(c) for c in vision.calls] == [sorted(PAGES)]
        assert after["status"] == "AWAITING_COMPLETION_FEE"
        assert after["settled_amount"] == 300.0

    def test_a_file_nobody_can_read_is_left_out(self, vision):
        neg = _negotiation()
        self._post(neg, [{"filename": "reply.exe", "content_type": "application/octet-stream", "content": "AAAA"}])
        assert vision.calls == []
        assert _reply(neg)["attachments"] == []


class TestEveryPageIsTheBill:
    def test_all_five_photos_are_read_together_and_price_the_bill(self, vision):
        vision.reading = {"total_billed": 300.0, "patient_due": 300.0}
        after = _deliver(_negotiation(), [_photo(p) for p in PAGES])

        assert [sorted(c) for c in vision.calls] == [sorted(PAGES)]
        assert after["settled_amount"] == 300.0
        assert after["status"] == "AWAITING_COMPLETION_FEE"
        assert after["completion_fee"] == completion_fee(ORIGINAL, 300.0)
        assert after["revised_bill_available"] is True
        assert _reply(after)["attachments"] == []

    def test_what_the_fee_buys_is_every_page(self, vision):
        vision.reading = {"patient_due": 300.0}
        neg = _deliver(_negotiation(), [_photo(p) for p in PAGES])
        assert client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf").status_code == 402

        client.post(f"/api/negotiations/{neg['id']}/pay/completion", json={"payment_reference": "pi_x"})

        bill = client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf")
        assert bill.headers["content-type"] == "application/pdf"
        assert len(pypdf.PdfReader(io.BytesIO(bill.content)).pages) == 5

    def test_numbered_photos_are_put_in_order(self):
        assert [d["filename"] for d in in_page_order([_photo(p) for p in PAGES])] == sorted(PAGES)
        assert [d["filename"] for d in in_page_order([_photo("p10.jpg"), _photo("p2.jpg")])] == ["p2.jpg", "p10.jpg"]

    def test_names_that_are_not_a_sequence_keep_the_senders_order(self):
        assert [d["filename"] for d in in_page_order([_photo("summary.jpg"), _photo("detail.jpg")])] == [
            "summary.jpg",
            "detail.jpg",
        ]

    def test_a_single_file_is_kept_exactly_as_it_came(self):
        photo = _photo("bill.jpg")
        assert combine_documents([photo]) is photo


class TestABillWeCannotPriceIsWithheld:
    def test_the_customer_cannot_open_it_and_staff_can(self, vision):
        neg = _deliver(_negotiation(), [_photo(p) for p in PAGES])

        assert _reply(neg)["attachments_locked"] is True
        assert len(_reply(neg)["attachments"]) == 5
        assert [_fetch(neg, i).status_code for i in range(5)] == [402] * 5
        assert _fetch(neg, staff=True).status_code == 200
        assert not neg["completion_fee"]

    def test_the_notice_does_not_say_it_is_free(self, vision):
        neg = _deliver(_negotiation(), [_photo(PAGES[0])])
        notices = " ".join(m["content_markdown"] for m in neg["messages"] if m["direction"] == "SYSTEM")
        assert "nothing to pay yet" in notices
        assert "free to view" not in notices

    def test_the_provider_is_not_chased_for_a_bill_they_sent(self, vision):
        neg = _deliver(_negotiation(), [_photo(PAGES[0])])
        assert neg["status"] == "ITEMIZED_BILL_RECEIVED"
        assert not neg["promise_ack_at"]
        assert not any("under review" in m["content_markdown"] for m in neg["messages"] if m["direction"] == "SYSTEM")

    @pytest.mark.parametrize("due", [428.53, 500.0])
    def test_a_bill_that_saves_nothing_is_free(self, vision, due):
        vision.reading = {"patient_due": due}
        neg = _deliver(_negotiation(), [_photo(PAGES[0])])
        assert _reply(neg)["attachments_locked"] is False
        assert _fetch(neg).status_code == 200

    def test_an_authorisation_form_is_not_a_bill(self, vision):
        neg = _deliver(
            _negotiation(),
            [_photo("form.jpg")],
            "We need a signed HIPAA authorization before we can discuss this account.",
        )
        assert _reply(neg)["attachments_locked"] is False


class TestAPersonPricesIt:
    def _held(self) -> dict:
        return _deliver(_negotiation(), [_photo(p) for p in PAGES])

    def test_their_figure_raises_the_fee_and_makes_it_the_new_bill(self, vision):
        neg = self._held()
        result = _price(neg, 300.0).json()

        after = result["negotiation"]
        assert result["outcome"] == "priced"
        assert after["status"] == "AWAITING_COMPLETION_FEE"
        assert after["completion_fee"] == completion_fee(ORIGINAL, 300.0)
        assert after["revised_bill_available"] is True
        assert after["escalated_at"] is None
        assert _reply(neg)["attachments"] == []

    def test_reading_it_again_can_price_it(self, vision):
        neg = self._held()
        vision.reading = {"patient_due": 300.0}
        assert _price(neg).json()["outcome"] == "priced"

    def test_reading_it_again_without_success_changes_nothing(self, vision):
        neg = self._held()
        assert _price(neg).json()["outcome"] == "held"
        assert _fetch(neg).status_code == 402
        assert len(_reply(neg)["attachments"]) == 5

    @pytest.mark.parametrize("balance", [ORIGINAL, 900.0])
    def test_no_reduction_releases_it_without_a_fee(self, vision, balance):
        neg = self._held()
        result = _price(neg, balance).json()
        assert result["outcome"] == "released"
        assert not result["negotiation"]["completion_fee"]
        assert _fetch(neg).status_code == 200

    def test_a_released_bill_is_not_locked_again_by_a_restart(self, vision):
        neg = self._held()
        _price(neg, ORIGINAL)
        database.init_db()
        assert _fetch(neg).status_code == 200

    def test_it_is_priced_once(self, vision):
        neg = self._held()
        assert _price(neg, 300.0).status_code == 200
        assert _price(neg, 100.0).status_code == 409

    def test_nothing_held_is_refused(self):
        assert _price(_negotiation(), 300.0).status_code == 409

    def test_a_negative_balance_is_refused(self, vision):
        assert _price(self._held(), -1).status_code == 400


class TestBillsAlreadyRecorded:
    def _set_lock(self, neg: dict, value) -> None:
        conn = database.get_connection()
        cursor = conn.cursor()
        cursor.execute(
            "UPDATE negotiation_messages SET attachments_locked = ? WHERE id = ?", (value, _reply(neg)["id"])
        )
        conn.commit()
        conn.close()

    def test_an_itemised_bill_from_before_the_column_is_withheld(self, vision):
        neg = _deliver(_negotiation(), [_photo(PAGES[0])], "The itemized statement is attached")
        assert _reply(neg)["analysis"]["category"] == "ITEMIZED_BILL_PROVIDED"
        self._set_lock(neg, None)
        assert _fetch(neg).status_code == 200

        database.init_db()

        assert _fetch(neg).status_code == 402

    def test_a_fee_already_paid_opens_it(self, vision):
        # Case f627d2dc: paid against staff's upload while the engine
        # still held the provider's copy.
        neg = _deliver(_negotiation(), [_photo(PAGES[0])])
        paid = client.post(f"/api/negotiations/{neg['id']}/pay/completion", json={"payment_reference": "pi_x"})
        assert paid.status_code == 200
        assert _fetch(neg).status_code == 200

    def test_a_closed_case_holds_nothing(self, vision):
        neg = _deliver(_negotiation(), [_photo(PAGES[0])])
        NegotiationRepository.update_fields(neg["id"], status="CLOSED_PROVIDER_DISPUTED")
        assert _fetch(neg).status_code == 200
