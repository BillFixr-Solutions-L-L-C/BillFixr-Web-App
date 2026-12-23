"""The provider attached the bill and the engine said nothing about it.

Reported 2026-12-23: "the provider said the revised bill is sent but still
saying pending". The email body read "A revised bill is attached below".
What the engine recorded was 155 characters of cover note, no figures, no
document -- and nothing anywhere that could tell us whether nothing had
been attached, or whether something had been attached and walked past.

The poller collects `application/pdf` and anything named `*.pdf`, and
ignores every other part without a word. A billing office that scans a
statement sends a PNG or a JPEG as often as a PDF; Segun's own test upload
two days earlier was a `.png`. So the one question worth asking about that
case -- was there a file? -- could only be answered by opening the mailbox
by hand.

These tests do not make an image bill readable. That is a separate piece
of work, and a dropped attachment that is merely logged is still a dropped
attachment. They make it impossible to drop one in silence.
"""

from __future__ import annotations

from email.message import EmailMessage

from engine.inbound_poller import collect_pdf_attachments

PDF_BYTES = b"%PDF-1.4\nnot really a pdf but it is bytes\n%%EOF\n"
PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 40


def _message(body: str = "A revised bill is attached below") -> EmailMessage:
    msg = EmailMessage()
    msg["From"] = "billing@provider.example"
    msg["Subject"] = "Re: Formal Billing Dispute"
    msg.set_content(body)
    return msg


class TestWhatIsRead:
    def test_a_pdf_by_content_type_is_collected(self) -> None:
        msg = _message()
        msg.add_attachment(PDF_BYTES, maintype="application", subtype="pdf", filename="bill.pdf")
        attachments, skipped = collect_pdf_attachments(msg)
        assert [a["filename"] for a in attachments] == ["bill.pdf"]
        assert attachments[0]["content"] == PDF_BYTES
        assert skipped == []

    def test_a_pdf_sent_under_the_wrong_content_type_is_still_collected(self) -> None:
        # Plenty of billing portals send application/octet-stream. The
        # filename is what saves it, and that has always been so.
        msg = _message()
        msg.add_attachment(
            PDF_BYTES, maintype="application", subtype="octet-stream", filename="revised-bill.PDF"
        )
        attachments, skipped = collect_pdf_attachments(msg)
        assert [a["filename"] for a in attachments] == ["revised-bill.PDF"]
        assert skipped == []

    def test_a_pdf_whose_name_does_not_end_in_pdf_is_still_collected(self) -> None:
        # The content type carries it on its own. Scanners and portals
        # name files "Statement_00412" and "document" with no extension at
        # all, and the bill is no less a bill for it.
        msg = _message()
        msg.add_attachment(
            PDF_BYTES, maintype="application", subtype="pdf", filename="Statement_00412"
        )
        attachments, skipped = collect_pdf_attachments(msg)
        assert [a["filename"] for a in attachments] == ["Statement_00412"]
        assert skipped == []

    def test_a_pdf_with_no_filename_at_all_is_collected_under_a_default(self) -> None:
        msg = _message()
        msg.add_attachment(PDF_BYTES, maintype="application", subtype="pdf")
        attachments, skipped = collect_pdf_attachments(msg)
        assert [a["filename"] for a in attachments] == ["attachment.pdf"]
        assert skipped == []

    def test_a_message_with_no_attachments_reports_nothing_either_way(self) -> None:
        attachments, skipped = collect_pdf_attachments(_message())
        assert attachments == []
        assert skipped == []

    def test_the_body_itself_is_never_mistaken_for_an_attachment(self) -> None:
        # text/plain and the multipart wrappers have no filename, which is
        # the whole test: a body counted as a dropped attachment would put
        # a warning in the log on every single email.
        msg = _message()
        msg.add_alternative("<p>A revised bill is attached below</p>", subtype="html")
        attachments, skipped = collect_pdf_attachments(msg)
        assert attachments == []
        assert skipped == []


class TestWhatIsSaidAboutTheRest:
    def test_a_scanned_image_bill_is_named_rather_than_dropped(self) -> None:
        # The reported shape. Still not read -- but no longer invisible.
        msg = _message()
        msg.add_attachment(PNG_BYTES, maintype="image", subtype="png", filename="statement.png")
        attachments, skipped = collect_pdf_attachments(msg)
        assert attachments == []
        assert skipped == ["statement.png (image/png)"]

    def test_the_filename_and_the_type_are_both_in_the_report(self) -> None:
        # Either alone is not enough to work out what the provider sent.
        msg = _message()
        msg.add_attachment(b"xx", maintype="image", subtype="jpeg", filename="scan 1.jpg")
        _, skipped = collect_pdf_attachments(msg)
        assert "scan 1.jpg" in skipped[0]
        assert "image/jpeg" in skipped[0]

    def test_every_dropped_attachment_is_named_not_just_the_first(self) -> None:
        msg = _message()
        msg.add_attachment(PNG_BYTES, maintype="image", subtype="png", filename="page1.png")
        msg.add_attachment(PNG_BYTES, maintype="image", subtype="png", filename="page2.png")
        _, skipped = collect_pdf_attachments(msg)
        assert skipped == ["page1.png (image/png)", "page2.png (image/png)"]

    def test_a_pdf_and_an_image_on_one_message_are_split_correctly(self) -> None:
        msg = _message()
        msg.add_attachment(PDF_BYTES, maintype="application", subtype="pdf", filename="bill.pdf")
        msg.add_attachment(PNG_BYTES, maintype="image", subtype="png", filename="cover.png")
        attachments, skipped = collect_pdf_attachments(msg)
        assert [a["filename"] for a in attachments] == ["bill.pdf"]
        assert skipped == ["cover.png (image/png)"]

    def test_a_pdf_that_decodes_to_nothing_is_reported_not_swallowed(self) -> None:
        # The worst of the lot: it looks like it was read. Nothing was.
        msg = _message()
        msg.add_attachment(b"", maintype="application", subtype="pdf", filename="empty.pdf")
        attachments, skipped = collect_pdf_attachments(msg)
        assert attachments == []
        assert skipped == ["empty.pdf (application/pdf, empty)"]

    def test_a_word_document_is_named_too(self) -> None:
        # Not only images. Anything we cannot read is worth knowing about.
        msg = _message()
        msg.add_attachment(
            b"doc",
            maintype="application",
            subtype="vnd.openxmlformats-officedocument.wordprocessingml.document",
            filename="Revised Statement.docx",
        )
        _, skipped = collect_pdf_attachments(msg)
        assert len(skipped) == 1
        assert "Revised Statement.docx" in skipped[0]
