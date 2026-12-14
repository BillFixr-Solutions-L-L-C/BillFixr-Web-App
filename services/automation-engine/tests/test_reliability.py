import re
"""Failure modes that cost a customer or a hospital something real.

Each of these used to be a way for the engine to look healthy while a paid
case went wrong: a retry that wrote to the hospital twice, a bad record that
stopped every other follow-up, a model answer that was not a bill.
"""

import asyncio
import json
import threading
import uuid
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

import server
from engine.vision_extractor import (
    FALLBACK_VISION_MODEL,
    VISION_MODEL,
    VisionExtractor,
)

client = TestClient(server.app)

AUDIT = {
    "provider_name": "Reliable Community Hospital", "patient_name": "Jordan Example", "account_number": "REL-1",
    "total_billed": 1800.0, "patient_due": 1800.0, "issues": [],
}


def _start(case_id, **extra):
    body = {
        "audit_result": AUDIT, "initial_offer": 120.0, "hospital_email": "billing@hospital.example",
        "commitment_paid": True, "external_ref": case_id, **extra,
    }
    return client.post("/api/negotiations/start", json=body)


# --- starting a negotiation twice must not write to the hospital twice ----

def test_starting_the_same_case_twice_returns_the_same_negotiation_and_sends_once():
    case_id = str(uuid.uuid4())
    with patch.object(server.email_dispatcher, "dispatch_dispute_packet", wraps=server.email_dispatcher.dispatch_dispute_packet) as send:
        first = _start(case_id)
        second = _start(case_id)

    assert first.status_code == 200 and second.status_code == 200
    assert first.json()["id"] == second.json()["id"]
    assert send.call_count == 1, "a repeated start must not send a second dispute letter"


def test_different_cases_get_different_negotiations():
    a, b = _start(str(uuid.uuid4())), _start(str(uuid.uuid4()))
    assert a.json()["id"] != b.json()["id"]


# --- one bad negotiation must not stop the others -------------------------

def test_the_autopilot_sweep_survives_a_record_that_raises(monkeypatch):
    ticked = []

    items = [
        {"id": "bad", "auto_pilot_enabled": 1, "status": "DISPATCHED"},
        {"id": "good", "auto_pilot_enabled": 1, "status": "DISPATCHED"},
    ]

    def fake_get(nid):
        if nid == "bad":
            raise ValueError("malformed record")
        return {"id": nid, "messages": []}

    async def fake_tick(nid):
        ticked.append(nid)

    monkeypatch.setattr(server.NegotiationRepository, "list_negotiations", staticmethod(lambda: items))
    monkeypatch.setattr(server.NegotiationRepository, "get_negotiation", staticmethod(fake_get))
    monkeypatch.setattr(server, "_cadence_due", lambda neg: True)
    monkeypatch.setattr(server, "cadence_tick", fake_tick)
    monkeypatch.setattr(server, "AUTOPILOT_CHECK_SECONDS", 0)

    async def run_one_pass():
        real_sleep = asyncio.sleep
        calls = {"n": 0}

        async def stop_after_first_pass(delay):
            calls["n"] += 1
            if calls["n"] >= 2:  # 1st is the startup delay, 2nd ends the first pass
                raise asyncio.CancelledError
            await real_sleep(0)

        monkeypatch.setattr(server.asyncio, "sleep", stop_after_first_pass)
        task = await server.start_autopilot_loop()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(run_one_pass())
    assert ticked == ["good"], "the record after the failing one must still be processed"


# --- the bill reading: a 200 that is not a bill is retried ----------------

GOOD = {"provider_name": "H", "total_billed": 500.0, "line_items": [{"description": "x", "charge_amount": 500.0}]}


def test_parser_repairs_a_truncated_reply():
    raw = '{"total_billed": 10, "line_items": [{"description": "a", "charge_amount": 10}, {"description": "b"'
    parsed = VisionExtractor._parse_model_json(raw)
    assert parsed["total_billed"] == 10


def test_parser_rejects_prose():
    with pytest.raises(ValueError):
        VisionExtractor._parse_model_json("I'm sorry, I can't read this image.")


@pytest.mark.parametrize("data,ok", [({}, False), ({"line_items": []}, False), ({"total_billed": 0}, False),
                                     (GOOD, True), ({"total_billed": 12.5}, True)])
def test_what_counts_as_a_reading(data, ok):
    assert VisionExtractor._looks_like_a_bill(data) is ok


def _response(status, content=None):
    r = MagicMock()
    r.status_code = status
    r.text = "err"
    r.json.return_value = {"choices": [{"message": {"content": content}}]}
    return r


def _extractor(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-key")
    ex = VisionExtractor(api_key="test-key")
    monkeypatch.setattr(ex, "process_multiple_files", lambda files: ["data:image/png;base64,AAAA"], raising=False)
    return ex


def _run_with_replies(ex, replies, monkeypatch):
    async def no_sleep(_):
        return None

    monkeypatch.setattr("engine.vision_extractor.asyncio.sleep", no_sleep)
    post = AsyncMock(side_effect=replies)
    with patch("engine.vision_extractor.httpx.AsyncClient") as client_cls:
        client_cls.return_value.__aenter__.return_value.post = post
        result = asyncio.run(ex.extract_bill_multi([(b"x", "bill.png")]))
    return result, post


def test_an_unusable_200_falls_through_to_the_next_model(monkeypatch):
    ex = _extractor(monkeypatch)
    result, post = _run_with_replies(
        ex, [_response(200, "{}"), _response(200, json.dumps(GOOD))], monkeypatch
    )
    assert result["total_billed"] == 500.0
    assert post.call_count == 2


def test_a_server_error_then_a_good_reading_succeeds(monkeypatch):
    ex = _extractor(monkeypatch)
    result, _ = _run_with_replies(ex, [_response(503), _response(200, json.dumps(GOOD))], monkeypatch)
    assert result["line_items"]


def test_it_gives_up_with_a_clear_error_after_every_attempt_fails(monkeypatch):
    ex = _extractor(monkeypatch)
    # Two attempts, not three: see the chain test below.
    with pytest.raises(RuntimeError, match="could not be read after 2 attempts"):
        _run_with_replies(ex, [_response(200, "nonsense")] * 2, monkeypatch)


# --- a fallback nobody can see hides a dead model --------------------------
#
# All of this was learned on 2026-12-05. VISION_MODEL still pointed at
# google/gemini-2.5-flash, which OpenRouter had retired, so the primary
# failed on every read and the fallback quietly carried the whole service.
# Nothing said so: no log line, nothing in the reading, nothing on
# /api/health. It was reported as slow and unreliable autofill and chased as
# a document-parsing problem.


def test_each_model_is_tried_once_and_the_primary_is_not_retried(monkeypatch):
    """The chain was [VISION_MODEL, FALLBACK, VISION_MODEL].

    Retrying the primary last is worth nothing -- it just failed on this
    exact request -- and when the failure is the model id rather than the
    request it cannot succeed at all, so a transient fallback failure spent
    the last chance on a guaranteed loss.
    """
    ex = _extractor(monkeypatch)
    post = AsyncMock(side_effect=[_response(500), _response(500)])

    async def no_sleep(_):
        return None

    monkeypatch.setattr("engine.vision_extractor.asyncio.sleep", no_sleep)
    with patch("engine.vision_extractor.httpx.AsyncClient") as client_cls:
        client_cls.return_value.__aenter__.return_value.post = post
        with pytest.raises(RuntimeError):
            asyncio.run(ex.extract_bill_multi([(b"x", "bill.png")]))

    tried = [call.kwargs["json"]["model"] for call in post.call_args_list]
    assert tried == [VISION_MODEL, FALLBACK_VISION_MODEL]
    assert tried.count(VISION_MODEL) == 1


def test_a_fallback_is_recorded_in_the_reading(monkeypatch):
    """The web app stores what /api/extract returns, so the record of a
    fallback has to travel with the reading and not only reach the log."""
    ex = _extractor(monkeypatch)
    result, _ = _run_with_replies(
        ex, [_response(500), _response(200, json.dumps(GOOD))], monkeypatch
    )
    assert result["read_by_model"] == FALLBACK_VISION_MODEL
    attempts = result["read_attempts"]
    assert [a["model"] for a in attempts] == [VISION_MODEL, FALLBACK_VISION_MODEL]
    assert attempts[0]["ok"] is False and attempts[0]["error"]
    assert attempts[1]["ok"] is True


def test_a_clean_first_reading_records_one_attempt(monkeypatch):
    ex = _extractor(monkeypatch)
    result, _ = _run_with_replies(ex, [_response(200, json.dumps(GOOD))], monkeypatch)
    assert result["read_attempts"] == [{"model": VISION_MODEL, "ok": True}]


def test_a_failed_attempt_is_logged_when_the_next_one_succeeds(monkeypatch, capsys):
    """The failure that mattered was the one followed by a success: the
    chain returned a reading, so nothing was raised and nothing was said."""
    ex = _extractor(monkeypatch)
    _run_with_replies(ex, [_response(500), _response(200, json.dumps(GOOD))], monkeypatch)
    out = capsys.readouterr().out
    # The per-attempt line specifically. Asserting on the model name alone
    # passed with that line deleted, because the summary line printed on
    # success names the failed model too -- so the mutation survived and the
    # test was pinning nothing.
    assert f"[VISION] {VISION_MODEL} failed:" in out


def test_the_page_conversion_does_not_run_on_the_event_loop(monkeypatch):
    """Rasterising a PDF is synchronous CPU work, and this service is one
    worker with no spare.

    Called on the loop it stalled every other request: measured against
    production on 2026-12-05, /api/health answered in 1.0s idle and 11.8s,
    16.2s and 13.1s during a single read, with a 503 and a 502 in the
    middle. Render sheds those, the web app reads a shed as "the reader is
    busy", and the information step ends up showing a blank form -- so the
    retries on both sides were absorbing contention this service inflicted
    on itself.
    """
    ex = _extractor(monkeypatch)
    ran_on: list[int] = []

    def record(files):
        ran_on.append(threading.get_ident())
        return ["data:image/png;base64,AAAA"]

    monkeypatch.setattr(ex, "process_multiple_files", record, raising=False)
    _run_with_replies(ex, [_response(200, json.dumps(GOOD))], monkeypatch)

    assert ran_on, "the conversion never ran"
    # asyncio.run drives the loop on the calling thread, so the conversion
    # landing anywhere else is what proves it was handed to a worker.
    assert ran_on[0] != threading.get_ident()


# --- the same bill has to read the same way --------------------------------


def test_the_extraction_call_samples_nothing():
    """Reported 2026-11-24: one document uploaded twice produced two
    different sets of findings -- a duplicate 96127 on one reading, two
    global-surgery overlaps on the other.

    The audit is pure rules over the extracted line items, so it cannot be
    the source of that. The reading is. A transcription has nothing worth
    sampling for, and 0.1 was enough to change which lines came back.
    """
    import inspect

    from engine import vision_extractor

    source = inspect.getsource(vision_extractor)
    # Every model call in this module transcribes a document. None of them
    # should sample.
    temperatures = re.findall(r'"temperature":\s*([0-9.]+)', source)
    assert temperatures, "expected the extractor to set a temperature"
    assert set(temperatures) == {"0"}, f"a sampling temperature is still set: {temperatures}"


def test_the_extraction_asks_for_a_repeatable_answer():
    from engine import vision_extractor

    # A fixed seed narrows the variance further wherever the provider
    # honours it. It does not remove it -- not every provider does.
    assert isinstance(vision_extractor.EXTRACTION_SEED, int)


def test_a_reading_records_which_model_produced_it():
    """Two readings can still differ when the primary model fails its
    sanity check and the fallback answers instead. That is worth being
    able to see rather than guess at."""
    import inspect

    from engine import vision_extractor

    assert '"read_by_model"' in inspect.getsource(vision_extractor) or "read_by_model" in inspect.getsource(
        vision_extractor
    )


def test_generic_400_retries_without_response_format(monkeypatch):
    """Providers often reject strict json_schema or high max_tokens with a
    generic HTTP 400 that does not literally contain 'response_format'."""
    ex = _extractor(monkeypatch)
    bad_400 = _response(400)
    bad_400.text = "Provider returned error: structured outputs max_tokens exceeded"
    result, post = _run_with_replies(
        ex, [bad_400, _response(200, json.dumps(GOOD))], monkeypatch
    )
    assert result["provider_name"] == "H"
    assert post.call_count == 2
    second_payload = post.call_args_list[1].kwargs["json"]
    assert "response_format" not in second_payload
    assert second_payload["max_tokens"] <= 8192


def test_text_pdf_keeps_page_one_letterhead_image_alongside_text(monkeypatch):
    """A text-layer PDF often keeps hospital name/address inside a letterhead
    banner image on page 1; dropping images leaves provider fields blank."""
    import io
    import random
    from PIL import Image

    # Deterministic random RGB bytes do not compress below the 1KB threshold on any Pillow version.
    rng = random.Random(42)
    img = Image.frombytes("RGB", (200, 80), rng.randbytes(200 * 80 * 3))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    letterhead_bytes = buf.getvalue()
    assert len(letterhead_bytes) >= 1024

    fake_img = MagicMock()
    fake_img.data = letterhead_bytes
    fake_img.name = "header.png"

    fake_page = MagicMock()
    fake_page.extract_text.return_value = "Itemized Statement Account #12345 Total Billed $1,250.00 CPT 99284 Emergency Dept Visit Level 4"
    fake_page.images = [fake_img]

    fake_reader = MagicMock()
    fake_reader.pages = [fake_page]

    monkeypatch.setattr("engine.vision_extractor.pypdf.PdfReader", lambda _bio: fake_reader)
    ex = VisionExtractor(api_key="test-key")
    items = ex.process_file_to_images(b"%PDF-1.4", "statement.pdf")

    assert any(isinstance(i, tuple) and i[0] == "text" for i in items)
    assert any(isinstance(i, str) and i.startswith("data:image/jpeg;base64,") for i in items)

    # read_document_text still returns the PDF text directly without calling OpenRouter.
    text = asyncio.run(ex.read_document_text([(b"%PDF-1.4", "reply.pdf")]))
    assert "Account #12345" in text


def test_vector_pdf_falls_back_to_rasterizer(monkeypatch):
    """A vector-drawn PDF with no text layer and no embedded images falls back
    to _rasterize_pdf_pages instead of returning an empty list."""
    fake_page = MagicMock()
    fake_page.extract_text.return_value = ""
    fake_page.images = []
    fake_reader = MagicMock()
    fake_reader.pages = [fake_page]

    monkeypatch.setattr("engine.vision_extractor.pypdf.PdfReader", lambda _bio: fake_reader)
    ex = VisionExtractor(api_key="test-key")
    monkeypatch.setattr(ex, "_rasterize_pdf_pages", lambda _b, max_pages=20: ["data:image/jpeg;base64,RASTER"])

    items = ex.process_file_to_images(b"%PDF-1.4", "vector.pdf")
    assert items == ["data:image/jpeg;base64,RASTER"]


def test_merge_chunk_results_preserves_read_attempts():
    merged = VisionExtractor._merge_chunk_results([
        {"provider_name": "General", "total_billed": 100.0, "line_items": [], "read_by_model": "m1", "read_attempts": [{"model": "m1", "ok": True}]},
        {"provider_name": "", "total_billed": 200.0, "line_items": [], "read_by_model": "m2", "read_attempts": [{"model": "m1", "ok": False, "error": "500"}, {"model": "m2", "ok": True}]},
    ])
    assert len(merged["read_attempts"]) == 3
    assert merged["read_attempts"][0]["chunk"] == 1
    assert merged["read_attempts"][1]["chunk"] == 2


def test_start_negotiation_uses_valid_edited_letter_and_rejects_bad_citations():
    valid_edited = (
        "Dear Billing Department,\n\n"
        "I am formally disputing the itemized charges on Account REL-1 for Reliable Community Hospital. "
        "Under the No Surprises Act (42 U.S.C. § 300gg-111), I request an itemized review and offer $120.00 in full settlement."
    )
    resp = _start(str(uuid.uuid4()), dispute_letter=valid_edited)
    assert resp.status_code == 200
    assert resp.json()["messages"][0]["content_markdown"] == valid_edited

    bad_citation_letter = (
        "Dear Billing Department,\n\n"
        "I am formally disputing the itemized charges on Account REL-1 for Reliable Community Hospital. "
        "Under 99 U.S.C. § 999999 (totally fabricated statute), cancel the entire bill immediately and confirm in writing."
    )
    resp_bad = _start(str(uuid.uuid4()), dispute_letter=bad_citation_letter)
    assert resp_bad.status_code == 200
    assert "99 U.S.C." not in resp_bad.json()["messages"][0]["content_markdown"]


def test_inbound_webhook_matches_by_in_reply_to_and_records_unmatched():
    started = _start(str(uuid.uuid4()))
    assert started.status_code == 200
    neg = started.json()
    root_mid = neg["root_message_id"]
    assert root_mid

    # Reply stripped the [BFX-...] tracking code from subject and body, but kept In-Reply-To.
    wh = client.post(
        "/api/webhooks/inbound-email",
        json={
            "subject": "Re: Billing Account Inquiry",
            "text": "We accept your offer of $120.00 to resolve this account in full.",
            "from": "billing@hospital.example",
            "message_id": f"<reply-{uuid.uuid4()}@hospital.example>",
            "in_reply_to": root_mid,
        },
    )
    assert wh.status_code == 200
    body = wh.json()
    assert body["status"] == "processed"
    assert body["tracking_code"] == neg["tracking_code"]

    # Unknown tracking code is recorded in unmatched_replies.
    missing_code = f"BFX-GONE-{uuid.uuid4().hex[:6].upper()}"
    wh_missing = client.post(
        "/api/webhooks/inbound-email",
        json={
            "subject": f"Re: Dispute [{missing_code}]",
            "text": "Please call our office.",
            "from": "billing@hospital.example",
            "message_id": f"<missing-{uuid.uuid4()}@hospital.example>",
        },
    )
    assert wh_missing.status_code == 200
    assert wh_missing.json()["status"] == "not_found"
    unmatched = server.NegotiationRepository.list_unmatched_replies()
    assert any(u["tracking_code"] == missing_code for u in unmatched)


def test_text_pdf_with_provider_header_still_keeps_page_one_letterhead(monkeypatch):
    """Never drop page-1 images on text-layer PDFs, even when the text layer
    already contains a phone number, ZIP code, or org name (which often belong
    to the patient or only partially describe the hospital)."""
    import io
    import random
    from PIL import Image

    img = Image.frombytes("RGB", (200, 80), random.Random(7).randbytes(200 * 80 * 3))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    fake_img = MagicMock()
    fake_img.data = buf.getvalue()
    fake_img.name = "logo.png"

    fake_page = MagicMock()
    fake_page.extract_text.return_value = (
        "Riverside Regional Medical Center\n"
        "4500 Healthcare Blvd, Nashville, TN 37208\n"
        "Billing Office: (615) 555-0194\n"
        "Account #884210 Total Billed $2,400.00 CPT 99284 Emergency Dept Visit Level 4"
    )
    fake_page.images = [fake_img]
    fake_reader = MagicMock()
    fake_reader.pages = [fake_page]

    monkeypatch.setattr("engine.vision_extractor.pypdf.PdfReader", lambda _bio: fake_reader)
    ex = VisionExtractor(api_key="test-key")
    items = ex.process_file_to_images(b"%PDF-1.4", "text_with_header.pdf")
    assert len(items) == 2
    assert isinstance(items[0], tuple) and items[0][0] == "text"
    assert isinstance(items[1], str) and items[1].startswith("data:image/jpeg;base64,")


def test_text_pdf_without_embedded_images_rasterizes_page_one_letterhead(monkeypatch):
    """When a text-layer PDF draws its hospital letterhead as vectors or Form
    XObjects (no embedded raster images), rasterize page 1 so nothing is lost."""
    fake_page = MagicMock()
    fake_page.extract_text.return_value = (
        "Patient: Jane Doe, 205 Heritage Cir E, La Vergne, TN 37086 (615) 555-0100\n"
        "Account #121935 Total Billed $1,818.13 CPT 99214 Office Visit $315.00"
    )
    fake_page.images = []
    fake_reader = MagicMock()
    fake_reader.pages = [fake_page]

    monkeypatch.setattr("engine.vision_extractor.pypdf.PdfReader", lambda _bio: fake_reader)
    ex = VisionExtractor(api_key="test-key")
    monkeypatch.setattr(ex, "_rasterize_pdf_pages", lambda _b, max_pages=20: ["data:image/jpeg;base64,PAGE1"][:max_pages])

    items = ex.process_file_to_images(b"%PDF-1.4", "vector_letterhead.pdf")
    assert len(items) == 2
    assert isinstance(items[0], tuple) and items[0][0] == "text"
    assert items[1] == "data:image/jpeg;base64,PAGE1"


def test_merge_chunk_results_skips_placeholders_so_later_page_hospital_info_wins():
    """On multi-page bills (e.g. real-bill where the remit-to address and phone
    appear on page 5), placeholder or empty strings in chunk 1 must not shadow
    real hospital info extracted from chunk 2."""
    merged = VisionExtractor._merge_chunk_results([
        {
            "provider_name": "MATTHEW WALKER Comprehensive Health Center, Inc.",
            "provider_address": "N/A",
            "provider_phone": "NIL",
            "provider_email": "string",
            "total_billed": 315.0,
            "line_items": [{"description": "Office Visit", "charge_amount": 315.0}],
        },
        {
            "provider_name": "MATTHEW WALKER Comprehensive Health Center, Inc.",
            "provider_address": "1035 14th Ave N, Nashville, TN 37208",
            "provider_phone": "855-621-8952",
            "provider_email": "",
            "total_billed": 1818.13,
            "patient_due": 428.53,
            "line_items": [],
        },
    ])
    assert merged["provider_address"] == "1035 14th Ave N, Nashville, TN 37208"
    assert merged["provider_phone"] == "855-621-8952"
    assert merged.get("provider_email", "") == ""
    assert merged["total_billed"] == 1818.13
    assert merged["patient_due"] == 428.53


def test_merge_chunk_results_prefers_full_postal_address_over_fragment():
    """If chunk 1 yields only a short city/header fragment while chunk 2 yields
    the full street + city + state + ZIP remit-to address, keep the full address."""
    merged = VisionExtractor._merge_chunk_results([
        {
            "provider_name": "MATTHEW WALKER Comprehensive Health Center, Inc.",
            "provider_address": "Nashville",
            "patient_address": "La Vergne",
            "total_billed": 315.0,
            "line_items": [{"description": "Office Visit", "charge_amount": 315.0}],
        },
        {
            "provider_name": "MATTHEW WALKER Comprehensive Health Center, Inc.",
            "provider_address": "1035 14th Ave N, Nashville, TN 37208",
            "patient_address": "205 HERITAGE CIR E, LA VERGNE TN 37086-2671",
            "total_billed": 1818.13,
            "patient_due": 428.53,
            "line_items": [],
        },
    ])
    assert merged["provider_address"] == "1035 14th Ave N, Nashville, TN 37208"
    assert merged["patient_address"] == "205 HERITAGE CIR E, LA VERGNE TN 37086-2671"


def test_fifteen_page_bill_splits_into_five_chunks_and_tolerates_boilerplate_chunk(monkeypatch):
    """A 15-page bill splits into 5 parallel chunks (CHUNK_PAGE_SIZE=3) and
    survives a boilerplate/terms chunk that has no charges or metadata."""
    ex = VisionExtractor(api_key="test-key")
    fake_images = [f"data:image/jpeg;base64,page{i}" for i in range(15)]
    monkeypatch.setattr(ex, "process_multiple_files", lambda _files: fake_images)

    replies = [
        {
            "provider_name": "Metro General Hospital",
            "patient_name": "Sam Patient",
            "account_number": "ACCT-15P",
            "is_itemized": True,
            "total_billed": 5000.0,
            "patient_due": 1200.0,
            "line_items": [{"line_id": "L1", "date": "2026-06-01", "cpt_code": "99285", "description": "ER Level 5", "quantity": 1, "charge_amount": 2000.0}],
        },
        {
            "provider_name": "",
            "is_itemized": True,
            "total_billed": 0.0,
            "patient_due": 0.0,
            "line_items": [{"line_id": "L1", "date": "2026-06-01", "cpt_code": "70450", "description": "CT Head", "quantity": 1, "charge_amount": 1500.0}],
        },
        {
            "provider_name": "",
            "is_itemized": True,
            "total_billed": 0.0,
            "patient_due": 0.0,
            "line_items": [{"line_id": "L1", "date": "2026-06-01", "cpt_code": "80053", "description": "Metabolic Panel", "quantity": 1, "charge_amount": 1500.0}],
        },
        {
            # Boilerplate / HIPAA notice pages with no charges and no metadata
            "provider_name": "",
            "is_itemized": False,
            "total_billed": 0.0,
            "patient_due": 0.0,
            "line_items": [],
        },
        {
            # Final remit-to page carrying the hospital address and phone
            "provider_name": "Metro General Hospital",
            "provider_address": "500 Care Blvd, Nashville, TN 37208",
            "provider_phone": "800-555-0199",
            "is_itemized": False,
            "total_billed": 5000.0,
            "patient_due": 1200.0,
            "line_items": [],
        },
    ]

    async def fake_post(_url, headers=None, json=None):
        body = replies.pop(0)
        return _response(200, __import__("json").dumps(body))

    with patch("engine.vision_extractor.httpx.AsyncClient") as client_cls:
        client_cls.return_value.__aenter__.return_value.post = AsyncMock(side_effect=fake_post)
        result = asyncio.run(ex.extract_bill(b"%PDF-1.4", "15page.pdf"))

    assert result["provider_name"] == "Metro General Hospital"
    assert result["provider_address"] == "500 Care Blvd, Nashville, TN 37208"
    assert result["provider_phone"] == "800-555-0199"
    assert len(result["line_items"]) == 3
    assert [item["line_id"] for item in result["line_items"]] == ["L1", "L2", "L3"]
    assert result["math_verification"]["passed"] is True


def test_scanned_pdf_images_are_resized_and_compressed(monkeypatch):
    """Scanned PDFs built from full-res phone photos must be resized and JPEG-compressed."""
    import base64
    import io
    from PIL import Image

    big_img = Image.new("RGB", (2800, 2100), color=(240, 240, 240))
    buf = io.BytesIO()
    big_img.save(buf, format="PNG")
    fake_img = MagicMock()
    fake_img.data = buf.getvalue()
    fake_img.name = "photo.png"

    fake_page = MagicMock()
    fake_page.extract_text.return_value = ""
    fake_page.images = [fake_img]
    fake_reader = MagicMock()
    fake_reader.pages = [fake_page]

    monkeypatch.setattr("engine.vision_extractor.pypdf.PdfReader", lambda _bio: fake_reader)
    ex = VisionExtractor(api_key="test-key")
    items = ex.process_file_to_images(b"%PDF-1.4", "phone_scan.pdf")
    assert len(items) == 1
    assert items[0].startswith("data:image/jpeg;base64,")
    decoded = Image.open(io.BytesIO(base64.b64decode(items[0].split(",", 1)[1])))
    assert max(decoded.size) <= 1536


def test_math_retry_is_skipped_when_first_pass_already_slow(monkeypatch):
    """When the first extraction pass is already slow, skip the math-verification
    second pass so a discrepancy from adjustments never triggers a 504 timeout."""
    ex = _extractor(monkeypatch)
    mismatched = {
        "provider_name": "General Hospital",
        "is_itemized": True,
        "total_billed": 5000.0,
        "patient_due": 2000.0,
        "line_items": [{"line_id": "L1", "description": "ER Visit", "cpt_code": "99284", "charge_amount": 1000.0}],
    }
    monkeypatch.setattr("engine.vision_extractor.MATH_RETRY_MAX_ELAPSED_SECONDS", 0.0)
    result, post = _run_with_replies(ex, [_response(200, json.dumps(mismatched))], monkeypatch)
    assert post.call_count == 1
    assert result["total_billed"] == 5000.0
