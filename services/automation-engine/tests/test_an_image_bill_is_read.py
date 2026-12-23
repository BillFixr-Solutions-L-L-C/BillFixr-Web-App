"""The hospital scanned the statement and we threw it away.

Reported 2026-12-23: "the provider said the revised bill is sent but still
saying pending", and, of the new-bill row, "its not showing the actual new
bill just a few text".

The inbound poller collected `application/pdf` and nothing else. A billing
office that scans a statement sends a PNG or a JPEG as often as a PDF --
Segun's own test upload two days earlier was a `.png` -- and every one of
those was walked past without a word. The provider wrote "A revised bill
is attached below"; what the engine stored was the cover note.

The reader was never the problem. `VisionExtractor.process_file_to_images`
sends anything that is not a PDF straight through as an image, which is how
an uploaded photo of a bill is read in the first place. The gap was the
collection, the "is this a document?" test downstream of it, and the
serving.

Four things had to change together, and each of them is a way to lose the
bill on its own:

1. the poller collects images as well as PDFs;
2. `revised_bill_has_arrived` counts an image as a document in hand, so a
   provider who attaches one is not treated as having promised a bill they
   already sent;
3. `read_attachment` branches on what the file is, rather than reaching the
   vision model only because pypdf happened to throw;
4. the bytes are stored and served under their real content type -- a PNG
   served as application/pdf opens in nothing, which is the same empty
   window the customer had already reported from a different cause.

Every test here fails against the old code.
"""

from __future__ import annotations

import asyncio
import io
from email.message import EmailMessage

import pytest
from fastapi.testclient import TestClient
import pypdf
from PIL import Image

from database import NegotiationRepository
from engine.inbound_poller import collect_readable_attachments
from engine import negotiator as negotiator_module
from engine.negotiator import process_revised_bill, revised_bill_has_arrived
from engine import revised_bill as revised_bill_module
from engine.revised_bill import _looks_like_pdf, read_attachment
from server import app

client = TestClient(app)

ACCOUNT = "IMG-BILL-1"
SETTLED = 400.00
TOTAL = 1200.00


def _png(text: str = "bill") -> bytes:
    """A real PNG, so nothing here passes on bytes that merely look like one."""
    buf = io.BytesIO()
    Image.new("RGB", (40, 20), (255, 255, 255)).save(buf, format="PNG")
    return buf.getvalue()


def _jpeg() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (40, 20), (250, 250, 250)).save(buf, format="JPEG")
    return buf.getvalue()


PDF_BYTES = (
    b"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n"
    b"2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"
)


def _text_pdf() -> bytes:
    """A real PDF carrying a real, extractable text layer.

    The font resource is not decoration: without a /Font entry pypdf
    extracts nothing from the content stream, and the file would take the
    scanned-PDF branch -- which would make the two tests below pass
    against the very behaviour they exist to rule out.
    """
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
    stream.set_data(
        b"BT /F1 12 Tf 20 200 Td "
        b"(Corrected statement. Balance due 400.00 for account IMG-BILL-1. Thank you.) Tj ET"
    )
    page[NameObject("/Contents")] = writer._add_object(stream)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _email_with(filename: str, payload: bytes, maintype: str, subtype: str) -> EmailMessage:
    msg = EmailMessage()
    msg["From"] = "billing@provider.example"
    msg["Subject"] = "Re: Formal Billing Dispute"
    msg.set_content("A revised bill is attached below")
    msg.add_attachment(payload, maintype=maintype, subtype=subtype, filename=filename)
    return msg


def _negotiation() -> dict:
    audit = {
        "provider_name": "Test Hospital",
        "patient_name": "Test Patient",
        "account_number": ACCOUNT,
        "total_billed": TOTAL,
        "patient_due": TOTAL,
        "issues": [],
    }
    started = client.post(
        "/api/negotiations/start",
        json={
            "audit_result": audit,
            "initial_offer": SETTLED,
            "dispute_letter": "",
            "hospital_email": "billing@riverside-demo.test",
            "commitment_paid": True,
        },
    ).json()
    NegotiationRepository.update_fields(
        started["id"], status="SETTLEMENT_AGREED", settled_amount=SETTLED
    )
    return NegotiationRepository.get_negotiation(started["id"])


# --- 1. the poller collects it ------------------------------------------


class TestTheScanIsCollected:
    @pytest.mark.parametrize(
        "filename,subtype",
        [("statement.png", "png"), ("scan.jpg", "jpeg"), ("bill.jpeg", "jpeg"), ("fax.tiff", "tiff")],
    )
    def test_a_scanned_bill_is_collected(self, filename, subtype) -> None:
        msg = _email_with(filename, _png(), "image", subtype)
        attachments, skipped = collect_readable_attachments(msg)
        assert [a["filename"] for a in attachments] == [filename]
        assert skipped == []

    def test_the_collected_scan_carries_its_content_type(self) -> None:
        # Without this the bytes are stored with nothing saying what they
        # are, and the serving route guesses PDF.
        msg = _email_with("statement.png", _png(), "image", "png")
        attachments, _ = collect_readable_attachments(msg)
        assert attachments[0]["media_type"] == "image/png"
        assert attachments[0]["kind"] == "image"

    def test_an_image_with_no_extension_is_saved_by_its_content_type(self) -> None:
        # Scanners attach "scan" and "Statement_00412" with no extension
        # at all, and the bill is no less a bill for it.
        msg = _email_with("scan", _png(), "image", "png")
        attachments, skipped = collect_readable_attachments(msg)
        assert [a["filename"] for a in attachments] == ["scan"]
        assert attachments[0]["kind"] == "image"
        assert skipped == []

    def test_an_image_sent_as_octet_stream_is_saved_by_its_filename(self) -> None:
        # Billing portals do this constantly.
        msg = _email_with("statement.png", _png(), "application", "octet-stream")
        attachments, skipped = collect_readable_attachments(msg)
        assert [a["filename"] for a in attachments] == ["statement.png"]
        assert skipped == []

    def test_a_pdf_is_still_marked_a_pdf(self) -> None:
        msg = _email_with("bill.pdf", PDF_BYTES, "application", "pdf")
        attachments, _ = collect_readable_attachments(msg)
        assert attachments[0]["kind"] == "pdf"
        assert attachments[0]["media_type"] == "application/pdf"

    def test_a_scan_and_a_pdf_on_one_message_are_both_collected(self) -> None:
        msg = _email_with("bill.pdf", PDF_BYTES, "application", "pdf")
        msg.add_attachment(_png(), maintype="image", subtype="png", filename="page2.png")
        attachments, skipped = collect_readable_attachments(msg)
        assert [a["filename"] for a in attachments] == ["bill.pdf", "page2.png"]
        assert skipped == []

    def test_something_we_still_cannot_read_is_still_named(self) -> None:
        msg = _email_with("Revised Statement.docx", b"doc", "application", "zip")
        attachments, skipped = collect_readable_attachments(msg)
        assert attachments == []
        assert len(skipped) == 1
        assert "Revised Statement.docx" in skipped[0]


# --- 2. it counts as a document in hand ----------------------------------


class TestAScanIsADocument:
    def test_a_scan_with_a_bare_cover_note_is_the_bill_arriving(self) -> None:
        # The reported email, word for word. No figures in the body, so
        # before this the case was treated as having been PROMISED a bill
        # that had in fact been sent.
        assert (
            revised_bill_has_arrived(
                "A revised bill is attached below",
                "ITEMIZED_BILL_PROVIDED",
                has_document=True,
                settled_amount=SETTLED,
                expected_account=ACCOUNT,
            )
            is True
        )

    def test_a_bare_cover_note_with_no_attachment_is_still_only_a_promise(self) -> None:
        # The #87 guard has to survive all of this: words alone are words.
        assert (
            revised_bill_has_arrived(
                "A revised bill is attached below",
                "ITEMIZED_BILL_PROVIDED",
                has_document=False,
                settled_amount=SETTLED,
                expected_account=ACCOUNT,
            )
            is False
        )


# --- 3. the reader branches on what it actually is -----------------------


class TestWhatCountsAsAPdf:
    """_looks_like_pdf, which decides which reader a file goes to.

    Asserted directly because each of these three signals is a separate
    way for a real bill to reach the wrong parser, and two of them are
    routinely wrong in provider mail.
    """

    def test_the_magic_number_is_enough_on_its_own(self) -> None:
        # The only one of the three a sender cannot get wrong, so it
        # outranks both of the others.
        assert _looks_like_pdf(PDF_BYTES, "statement.png", "image/png") is True

    def test_the_declared_type_is_enough_on_its_own(self) -> None:
        assert _looks_like_pdf(b"not pdf bytes", "statement", "application/pdf") is True

    def test_the_filename_is_enough_on_its_own(self) -> None:
        # application/octet-stream under a .pdf name, which billing
        # portals send constantly.
        assert _looks_like_pdf(b"not pdf bytes", "bill.pdf", "application/octet-stream") is True

    def test_a_real_image_is_not_a_pdf_by_any_of_them(self) -> None:
        assert _looks_like_pdf(_png(), "statement.png", "image/png") is False

    def test_a_file_with_nothing_to_go_on_is_not_assumed_to_be_a_pdf(self) -> None:
        assert _looks_like_pdf(b"", "", None) is False


class TestTheReaderKnowsWhatItHas:
    def test_an_image_goes_to_the_vision_model(self, monkeypatch) -> None:
        # Observed, not inferred. TESTING makes the vision path return
        # empty, which is indistinguishable from pypdf failing on a PNG --
        # and pypdf failing is precisely the accident this replaced.
        seen: list = []

        async def _record(file_bytes, filename, fallback=""):
            seen.append((file_bytes, filename))
            return "VISION READ THIS"

        monkeypatch.setattr(revised_bill_module, "_read_with_vision", _record)
        png = _png()
        assert asyncio.run(read_attachment(png, "statement.png", "image/png")) == "VISION READ THIS"
        assert seen == [(png, "statement.png")]

    def test_an_image_is_never_handed_to_the_pdf_parser(self, monkeypatch) -> None:
        # Asserted separately from the test above because the two are not
        # the same claim. Before the branch was explicit, an image DID
        # reach the vision model -- but only after pypdf had been handed a
        # PNG and thrown, with the exception swallowed. The output was the
        # same, so nothing about the result could tell the two apart.
        #
        # It is not merely tidiness: a multi-page TIFF scan is megabytes,
        # and parsing it as a PDF is work done to produce an exception.
        # Recorded rather than raised: the reader wraps the parse in
        # `except Exception`, so an AssertionError thrown from here would
        # be swallowed and the test would pass against the bug.
        parsed: list = []
        real_reader = revised_bill_module.pypdf.PdfReader

        def _watch(*args, **kwargs):
            parsed.append(args[:1])
            return real_reader(*args, **kwargs)

        monkeypatch.setattr(revised_bill_module.pypdf, "PdfReader", _watch)

        async def _record(file_bytes, filename, fallback=""):
            return "VISION READ THIS"

        monkeypatch.setattr(revised_bill_module, "_read_with_vision", _record)
        assert asyncio.run(read_attachment(_png(), "statement.png", "image/png")) == "VISION READ THIS"
        assert parsed == []

    def test_a_pdf_with_a_text_layer_never_reaches_the_vision_model(self, monkeypatch) -> None:
        # The other half. Sending every PDF to a paid vision model when
        # its text is right there would be a bill of its own.
        async def _fail(*args, **kwargs):
            raise AssertionError("the vision model should not have been called")

        monkeypatch.setattr(revised_bill_module, "_read_with_vision", _fail)
        assert "Balance due" in asyncio.run(read_attachment(_text_pdf(), "bill.pdf", "application/pdf"))

    def test_a_scanned_pdf_with_no_text_layer_goes_to_the_vision_model(self, monkeypatch) -> None:
        async def _record(file_bytes, filename, fallback=""):
            return "VISION READ THIS"

        monkeypatch.setattr(revised_bill_module, "_read_with_vision", _record)
        assert asyncio.run(read_attachment(PDF_BYTES, "bill.pdf", "application/pdf")) == "VISION READ THIS"

    def test_a_pdf_mislabelled_as_an_image_is_still_read_as_a_pdf(self, monkeypatch) -> None:
        async def _fail(*args, **kwargs):
            raise AssertionError("the vision model should not have been called")

        monkeypatch.setattr(revised_bill_module, "_read_with_vision", _fail)
        assert "Balance due" in asyncio.run(read_attachment(_text_pdf(), "statement.png", "image/png"))


# --- 4. it is stored and served as what it is ----------------------------


class TestTheScanOpens:
    def _with_image_bill(self, media_type: str = "image/png", payload: bytes | None = None) -> dict:
        neg = _negotiation()
        asyncio.run(
            process_revised_bill(
                neg,
                f"Corrected statement for account {ACCOUNT}. Balance due ${SETTLED:,.2f}.",
                payload if payload is not None else _png(),
                "statement.png",
                media_type,
            )
        )
        return NegotiationRepository.get_negotiation(neg["id"])

    def test_the_scan_is_stored_as_the_bill(self) -> None:
        neg = self._with_image_bill()
        assert neg["revised_bill_has_pdf"] is True
        assert NegotiationRepository.get_revised_bill_pdf_bytes(neg["id"]) is not None

    def test_the_stored_scan_keeps_its_content_type(self) -> None:
        neg = self._with_image_bill()
        assert NegotiationRepository.get_revised_bill_media_type(neg["id"]) == "image/png"

    def test_the_scan_is_served_as_an_image_not_as_a_pdf(self) -> None:
        # The whole point. Served as application/pdf it downloads as a
        # file that opens in nothing.
        neg = self._with_image_bill()
        NegotiationRepository.update_fields(neg["id"], completion_paid=1)
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf")
        assert r.status_code == 200
        assert r.headers["content-type"] == "image/png"
        assert "revised-bill.png" in r.headers["content-disposition"]

    def test_a_jpeg_is_served_as_a_jpeg_under_a_jpg_name(self) -> None:
        neg = self._with_image_bill("image/jpeg", _jpeg())
        NegotiationRepository.update_fields(neg["id"], completion_paid=1)
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf")
        assert r.headers["content-type"] == "image/jpeg"
        assert "revised-bill.jpg" in r.headers["content-disposition"]

    def test_the_team_can_open_the_scan_before_the_fee_is_paid(self) -> None:
        # Staff check the bill against the agreed figure BEFORE the
        # customer is asked to pay, so the staff route must carry the type
        # too, not only the customer's.
        neg = self._with_image_bill()
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill/staff-pdf")
        assert r.status_code == 200
        assert r.headers["content-type"] == "image/png"

    def test_a_bill_stored_before_images_existed_is_still_served_as_a_pdf(self) -> None:
        # Null media type on every row written before 2026-12-23, and for
        # those a PDF is exactly what it is.
        neg = _negotiation()
        NegotiationRepository.update_fields(
            neg["id"],
            revised_bill_markdown="Corrected.",
            revised_bill_media_type=None,
            completion_paid=1,
        )
        import base64

        NegotiationRepository.update_fields(
            neg["id"], revised_bill_pdf_b64=base64.b64encode(PDF_BYTES).decode("ascii")
        )
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill/pdf")
        assert r.status_code == 200
        assert r.headers["content-type"] == "application/pdf"
        assert "revised-bill.pdf" in r.headers["content-disposition"]

    def test_the_gated_text_route_reports_the_scan_as_a_file(self) -> None:
        # It read the legacy path column alone, so every bill stored as
        # bytes answered "no file" -- which is what the customer's route
        # keys off to decide whether to offer the document at all.
        neg = self._with_image_bill()
        NegotiationRepository.update_fields(neg["id"], completion_paid=1)
        r = client.get(f"/api/negotiations/{neg['id']}/revised-bill")
        assert r.status_code == 200
        assert r.json()["has_pdf"] is True


# --- end to end, through the path an email actually takes ----------------


class TestTheScanSurvivesTheWholeInboundPath:
    """collect_readable_attachments -> analyze_hospital_response -> stored.

    The unit tests above each cover one link. This covers the handover
    between them, which is where the bill was being lost: the poller's
    attachment dict reached `analyze_hospital_response`, which picked the
    document out of it by looking for a `.pdf` filename and found none.
    """

    @pytest.fixture(autouse=True)
    def _offline(self, monkeypatch):
        monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
        monkeypatch.setenv("AUTOPILOT_HOLD_FOR_REVIEW", "0")

    def _deliver(self, neg: dict, body: str, msg: EmailMessage) -> dict:
        """Exactly what the poller does: collect, then hand over."""
        attachments, _ = collect_readable_attachments(msg)
        service = negotiator_module.NegotiationService(api_key="")
        return asyncio.run(
            service.analyze_hospital_response(
                negotiation_id=neg["id"],
                hospital_message_text=body,
                sender_email="billing@riverside-demo.test",
                subject=f"Re: Formal Billing Dispute [{neg['tracking_code']}]",
                attachments=attachments,
            )
        )

    def test_a_scan_with_a_bare_cover_note_is_taken_as_the_bill(self) -> None:
        # The reported email. No figures in the body at all, so the only
        # thing that can make this the bill is the attachment.
        neg = _negotiation()
        result = self._deliver(
            neg, "A revised bill is attached below", _email_with("statement.png", _png(), "image", "png")
        )
        assert result["analysis"]["new_status"] == "AWAITING_COMPLETION_FEE"

    def test_the_scan_itself_is_stored_not_just_the_cover_note(self) -> None:
        # "its not showing the actual new bill just a few text" -- the
        # cover note was all that was ever kept.
        neg = _negotiation()
        self._deliver(
            neg,
            f"Corrected statement for account {ACCOUNT}. Balance due ${SETTLED:,.2f}.",
            _email_with("statement.png", _png(), "image", "png"),
        )
        stored = NegotiationRepository.get_negotiation(neg["id"])
        assert stored["revised_bill_has_pdf"] is True
        assert NegotiationRepository.get_revised_bill_media_type(neg["id"]) == "image/png"

    def test_a_cover_note_with_no_attachment_is_still_only_a_promise(self) -> None:
        # The #87 guard, through the same path: nothing attached, no
        # figures, so nothing has arrived.
        neg = _negotiation()
        plain = EmailMessage()
        plain["From"] = "billing@provider.example"
        plain.set_content("A revised bill is attached below")
        result = self._deliver(neg, "A revised bill is attached below", plain)
        assert result["analysis"]["new_status"] != "AWAITING_COMPLETION_FEE"
        assert NegotiationRepository.get_negotiation(neg["id"])["revised_bill_has_pdf"] is False
