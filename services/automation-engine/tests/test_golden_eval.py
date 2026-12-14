"""Golden benchmark evaluation suite for extraction math verification, chunking,
structured JSON schema payload, and end-to-end audit accuracy."""

import asyncio
import json
import os
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from engine.audit_engine import BillAuditor
from engine.vision_extractor import EXTRACTION_JSON_SCHEMA, VisionExtractor

GOLDEN_PATH = os.path.join(os.path.dirname(__file__), "fixtures", "golden_bills.json")
GOLDEN_CASES = json.load(open(GOLDEN_PATH, encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", GOLDEN_CASES, ids=[c["id"] for c in GOLDEN_CASES])
def test_golden_bill_math_and_audit_accuracy(case):
    bill = case["bill"]
    math_res = VisionExtractor.verify_extraction_math(bill)
    assert math_res["passed"] is case["expected_math_passed"]

    audit = BillAuditor().audit_bill(bill)
    found_types = {i["type"] for i in audit["issues"]}
    for expected in case["expected_issue_types"]:
        assert expected in found_types, f"{case['id']}: missing expected issue type {expected}"


def test_extraction_sends_strict_json_schema_and_retries_math_mismatch():
    ex = VisionExtractor(api_key="test-key")
    # Pass 1: missing L2 so line sum ($100) != total_billed ($500)
    first_reply = {
        "provider_name": "General Hospital",
        "patient_name": "Jane Doe",
        "account_number": "A1",
        "is_itemized": True,
        "total_billed": 500.0,
        "insurance_paid": 0.0,
        "patient_due": 500.0,
        "line_items": [{"line_id": "L1", "date": "2026-08-01", "cpt_code": "83036", "description": "A1C", "quantity": 1, "charge_amount": 100.0}],
    }
    # Pass 2 (math retry): finds the missing $400 line item!
    second_reply = {
        **first_reply,
        "line_items": [
            {"line_id": "L1", "date": "2026-08-01", "cpt_code": "83036", "description": "A1C", "quantity": 1, "charge_amount": 100.0},
            {"line_id": "L2", "date": "2026-08-01", "cpt_code": "99214", "description": "Office Visit", "quantity": 1, "charge_amount": 400.0},
        ],
    }

    captured_payloads = []
    replies = [first_reply, second_reply]

    async def fake_post(url, headers=None, json=None):
        captured_payloads.append(json)
        body = replies.pop(0)
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = {"choices": [{"message": {"content": __import__("json").dumps(body)}}]}
        return resp

    fake_client = MagicMock()
    fake_client.post = AsyncMock(side_effect=fake_post)
    fake_client.__aenter__ = AsyncMock(return_value=fake_client)
    fake_client.__aexit__ = AsyncMock(return_value=None)

    with patch.object(ex, "process_multiple_files", return_value=[("text", "Bill text")]), \
         patch("engine.vision_extractor.httpx.AsyncClient", return_value=fake_client):
        result = asyncio.run(ex.extract_bill(b"pdf", "bill.pdf"))

    assert captured_payloads[0]["response_format"] == EXTRACTION_JSON_SCHEMA
    assert len(captured_payloads) == 2
    assert len(result["line_items"]) == 2
    assert result["math_verification"]["passed"] is True


def test_long_image_bill_chunks_and_merges_line_items_and_hospital_info():
    ex = VisionExtractor(api_key="test-key")
    # 7 image pages -> 3 chunks (3 + 3 + 1) at default CHUNK_PAGE_SIZE=3
    fake_images = [f"data:image/jpeg;base64,page{i}" for i in range(7)]
    chunk_replies = [
        {
            "provider_name": "Big Hospital",
            "patient_name": "Alex",
            "account_number": "UB-9",
            "is_itemized": True,
            "total_billed": 1000.0,
            "patient_due": 400.0,
            "line_items": [{"line_id": "L1", "date": "2026-07-01", "cpt_code": "99284", "description": "ER", "quantity": 1, "charge_amount": 600.0}],
        },
        {
            "provider_name": "Big Hospital",
            "is_itemized": True,
            "total_billed": 1000.0,
            "patient_due": 400.0,
            "line_items": [{"line_id": "L1", "date": "2026-07-01", "cpt_code": "70450", "description": "CT", "quantity": 1, "charge_amount": 400.0}],
        },
        {
            # Cover/remit-to page with hospital address/phone and no line items
            "provider_name": "Big Hospital",
            "provider_address": "100 Medical Center Dr, Nashville, TN 37208",
            "provider_phone": "855-621-8952",
            "is_itemized": False,
            "total_billed": 0.0,
            "patient_due": 0.0,
            "line_items": [],
        },
    ]

    async def fake_post(url, headers=None, json=None):
        body = chunk_replies.pop(0)
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = {"choices": [{"message": {"content": __import__("json").dumps(body)}}]}
        return resp

    fake_client = MagicMock()
    fake_client.post = AsyncMock(side_effect=fake_post)
    fake_client.__aenter__ = AsyncMock(return_value=fake_client)
    fake_client.__aexit__ = AsyncMock(return_value=None)

    with patch.object(ex, "process_multiple_files", return_value=fake_images), \
         patch("engine.vision_extractor.httpx.AsyncClient", return_value=fake_client):
        result = asyncio.run(ex.extract_bill(b"pdf", "long_bill.pdf"))

    assert len(result["line_items"]) == 2
    assert [i["line_id"] for i in result["line_items"]] == ["L1", "L2"]
    assert result["provider_address"] == "100 Medical Center Dr, Nashville, TN 37208"
    assert result["provider_phone"] == "855-621-8952"
    assert result["math_verification"]["passed"] is True
