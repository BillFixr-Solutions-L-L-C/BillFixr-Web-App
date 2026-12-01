"""Regression tests for deep-dive fixes across extraction, auditing, negotiation,
inbound polling, and no-response follow-up cadence."""

import asyncio
from email.mime.text import MIMEText
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import server
from database import NegotiationRepository
from engine.audit_engine import BillAuditor
from engine.inbound_poller import InboundEmailPoller
from engine.negotiator import NegotiationService, receive_revised_bill


def test_99214_not_flagged_as_preop_without_surgery():
    auditor = BillAuditor()
    bill = {
        "provider_name": "Community Clinic",
        "total_billed": 315.0,
        "patient_due": 315.0,
        "is_itemized": True,
        "line_items": [
            {"line_id": "L1", "date": "2026-08-11", "cpt_code": "99214", "description": "OFFICE/OUTPATIENT VISIT, EST", "charge_amount": 315.0}
        ],
    }
    res = auditor.audit_bill(bill)
    assert not any(i["type"] == "unbundling" and i.get("cpt_code") == "99214" for i in res["issues"])


def test_99214_flagged_when_surgery_present():
    auditor = BillAuditor()
    bill = {
        "provider_name": "General Hospital",
        "total_billed": 5315.0,
        "patient_due": 5315.0,
        "is_itemized": True,
        "line_items": [
            {"line_id": "L1", "date": "2026-08-11", "cpt_code": "99214", "description": "OFFICE VISIT", "charge_amount": 315.0},
            {"line_id": "L2", "date": "2026-08-11", "cpt_code": "47562", "description": "Laparoscopic cholecystectomy", "charge_amount": 5000.0},
        ],
    }
    res = auditor.audit_bill(bill)
    assert any(i["type"] == "unbundling" and i.get("cpt_code") == "99214" for i in res["issues"])


def test_patient_due_zero_is_not_overwritten_by_total_billed():
    auditor = BillAuditor()
    bill = {
        "provider_name": "General Hospital",
        "total_billed": 2000.0,
        "patient_due": 0.0,
        "is_itemized": True,
        "line_items": [
            {"line_id": "L1", "date": "2026-08-11", "cpt_code": "82962", "description": "Glucose", "charge_amount": 35.0}
        ],
    }
    res = auditor.audit_bill(bill)
    assert res["patient_due"] == 0.0


def test_heuristic_does_not_treat_payment_in_full_demand_as_acceptance():
    svc = NegotiationService(api_key="")
    res = svc._heuristic_analyze_response(
        "We reviewed your dispute and demand payment in full of $1,818.13. The full balance remains due.",
        current_offer=250.0,
        current_demanded=1818.13,
        patient_name="Jane Doe",
        provider_name="General Hospital",
        account_number="ACC-1",
    )
    assert res["category"] == "DISPUTE_REJECTED"
    assert res["is_great_deal"] is False


def test_completion_fee_uses_original_balance_due_not_gross_total_billed():
    neg = NegotiationRepository.create_negotiation(
        provider_name="MWCHC",
        patient_name="Jane Doe",
        account_number="ACC-1",
        total_billed=1818.13,
        patient_due=428.53,
        initial_offer=150.0,
        audit_result={"issues": []},
        initial_letter="Dear Billing,",
        hipaa_auth_text="HIPAA",
        hospital_email="billing@mwchc.org",
    )
    NegotiationRepository.update_fields(neg["id"], settled_amount=228.53, completion_fee_rate=0.20)
    refreshed = NegotiationRepository.get_negotiation(neg["id"])
    updated = receive_revised_bill(refreshed, "Revised bill showing $228.53")
    # Savings = 428.53 - 228.53 = 200.00; 20% fee = $40.00 (NOT 20% of 1818.13 - 228.53 = $318!)
    assert updated["completion_fee"] == 40.0


def test_auto_rebuttal_threads_onto_inbound_hospital_message_id():
    neg = NegotiationRepository.create_negotiation(
        provider_name="General Hospital",
        patient_name="Jane Doe",
        account_number="ACC-2",
        total_billed=1000.0,
        patient_due=1000.0,
        initial_offer=300.0,
        audit_result={"issues": []},
        initial_letter="Dear Billing,",
        hipaa_auth_text="HIPAA",
        hospital_email="billing@hospital.example",
    )
    svc = NegotiationService(api_key="")
    captured = {}

    def fake_dispatch(**kwargs):
        captured.update(kwargs)
        return {"message_id": "<rebuttal-1@billfixr.com>", "mode": "TESTING_CONNECTED", "delivered": True}

    with patch("engine.email_dispatcher.email_dispatcher.dispatch_dispute_packet", side_effect=fake_dispatch):
        asyncio.run(
            svc.analyze_hospital_response(
                negotiation_id=neg["id"],
                hospital_message_text="We found no billing error and the full balance remains due.",
                sender_email="billing@hospital.example",
                subject="Re: Dispute",
                inbound_message_id="<hospital-reply-99@hospital.example>",
            )
        )

    assert captured["in_reply_to"] == "<hospital-reply-99@hospital.example>"
    assert "<hospital-reply-99@hospital.example>" in captured["references"]


def test_zero_savings_counter_offer_is_not_auto_accepted():
    neg = NegotiationRepository.create_negotiation(
        provider_name="General Hospital",
        patient_name="Jane Doe",
        account_number="ACC-3",
        total_billed=1000.0,
        patient_due=1000.0,
        initial_offer=800.0,
        audit_result={"issues": []},
        initial_letter="Dear Billing,",
        hipaa_auth_text="HIPAA",
        hospital_email="billing@hospital.example",
    )
    svc = NegotiationService(api_key="")
    res = asyncio.run(
        svc.analyze_hospital_response(
            negotiation_id=neg["id"],
            hospital_message_text="We cannot accept $800.00. Instead we counter with $1,000.00.",
            sender_email="billing@hospital.example",
        )
    )
    assert res["analysis"].get("auto_pilot_executed") is not True
    assert res["negotiation"]["status"] != "SETTLEMENT_AGREED"


def test_inbound_poller_skips_own_re_followups_and_extracts_html_only_replies():
    poller = InboundEmailPoller()
    poller.user = "advocate@billfixr.com"
    poller.password = "secret"

    neg = NegotiationRepository.create_negotiation(
        provider_name="General Hospital",
        patient_name="Jane Doe",
        account_number="ACC-4",
        total_billed=1000.0,
        patient_due=1000.0,
        initial_offer=300.0,
        audit_result={"issues": []},
        initial_letter="Dear Billing,",
        hipaa_auth_text="HIPAA",
        hospital_email="billing@hospital.example",
    )
    code = neg["tracking_code"]

    # 1) Our own Re: follow-up email (must be skipped!)
    own_msg = MIMEText(f"Follow-up regarding {code}", "plain")
    own_msg["From"] = "BillFixr Advocate <advocate@billfixr.com>"
    own_msg["Subject"] = f"Re: Follow-Up #1 [{code}]"
    own_msg["Message-ID"] = "<own-1@billfixr.com>"

    # 2) Hospital HTML-only reply (must be extracted & ingested!)
    html_msg = MIMEText(f"<html><body><p>We received your dispute for {code} and will review it.</p></body></html>", "html")
    html_msg["From"] = "billing@hospital.example"
    html_msg["Subject"] = f"Re: Dispute [{code}]"
    html_msg["Message-ID"] = "<hosp-html-1@hospital.example>"

    with patch.object(poller, "is_configured", return_value=True), \
         patch.object(poller, "_fetch_recent_raw_messages", return_value=[own_msg.as_bytes(), html_msg.as_bytes()]):
        poller.negotiation_service.api_key = ""
        processed = asyncio.run(poller.sync_inbound_emails())

    assert len(processed) == 1
    assert processed[0]["sender"] == "billing@hospital.example"
    assert "will review it" in processed[0]["cleaned_body"]


def test_cadence_due_handles_naive_and_z_timestamps_and_unordered_messages():
    old = (datetime.now(timezone.utc) - timedelta(hours=80)).replace(tzinfo=None).isoformat()
    recent = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat().replace("+00:00", "Z")

    # Unordered: recent appears BEFORE old; max() must see recent and NOT be due.
    neg_recent = {
        "cadence_step": 0,
        "messages": [
            {"direction": "OUTBOUND", "created_at": recent},
            {"direction": "OUTBOUND", "created_at": old},
        ],
    }
    assert server._cadence_due(neg_recent) is False

    # Only old naive timestamp: must parse safely as UTC and be due.
    neg_old = {
        "cadence_step": 0,
        "messages": [{"direction": "OUTBOUND", "created_at": old}],
    }
    assert server._cadence_due(neg_old) is True


def test_same_visit_duplicates_caught_across_date_formats_and_em_quantity():
    auditor = BillAuditor()
    bill = {
        "provider_name": "Community Clinic",
        "date_of_service": "2025-08-11",
        "total_billed": 700.0,
        "patient_due": 700.0,
        "is_itemized": True,
        "line_items": [
            {"line_id": "L1", "date": "08/11/2025", "cpt_code": "83036", "description": "A1C Test", "charge_amount": 76.0},
            {"line_id": "L2", "date": "2025-08-11", "cpt_code": "83036", "description": "A1C Test", "charge_amount": 76.0},
            {"line_id": "L3", "date": "", "cpt_code": "99214", "description": "Office Visit", "quantity": 2, "charge_amount": 548.0},
        ],
    }
    res = auditor.audit_bill(bill)
    dup_issues = [i for i in res["issues"] if i["type"] == "duplicate_charge"]
    assert any(i.get("cpt_code") == "83036" and i.get("line_id") == "L2" for i in dup_issues)
    assert any(i.get("cpt_code") == "99214" and i.get("line_id") == "L3" and i["disputed_amount"] == 274.0 for i in dup_issues)


def test_completion_payment_endpoint_is_idempotent_and_zero_settlement_preserved():
    from fastapi.testclient import TestClient

    client = TestClient(server.app)
    neg = NegotiationRepository.create_negotiation(
        provider_name="Charity Hospital",
        patient_name="Jane Doe",
        account_number="ACC-5",
        total_billed=1000.0,
        patient_due=1000.0,
        initial_offer=0.0,
        audit_result={"issues": []},
        initial_letter="Dear Billing,",
        hipaa_auth_text="HIPAA",
        hospital_email="billing@charity.example",
    )

    # $0.00 settlement (100% charity write-off) must NOT fall back to $1000.
    accept_resp = client.post(f"/api/negotiations/{neg['id']}/accept", json={"accepted_amount": 0.0})
    assert accept_resp.status_code == 200
    assert accept_resp.json()["negotiation"]["settled_amount"] == 0.0

    # Completion payment must be idempotent on webhook retry.
    NegotiationRepository.update_fields(neg["id"], status="AWAITING_COMPLETION_FEE", completion_fee=50.0, completion_paid=0)
    first = client.post(f"/api/negotiations/{neg['id']}/pay/completion", json={"payment_reference": "pi_1"})
    second = client.post(f"/api/negotiations/{neg['id']}/pay/completion", json={"payment_reference": "pi_1"})
    assert first.status_code == 200
    assert second.status_code == 200
    assert second.json()["status"] == "paid"

    # Missing negotiation returns 404 (not 500).
    assert client.post("/api/negotiations/does-not-exist/accept", json={}).status_code == 404
    assert client.post("/api/negotiations/does-not-exist/counter", json={"revised_offer": 100, "counter_letter_text": "hi"}).status_code == 404


def test_inbound_email_webhook_dedupes_retries_and_reads_html_body():
    from fastapi.testclient import TestClient

    client = TestClient(server.app)
    neg = NegotiationRepository.create_negotiation(
        provider_name="General Hospital",
        patient_name="Jane Doe",
        account_number="ACC-6",
        total_billed=1000.0,
        patient_due=1000.0,
        initial_offer=300.0,
        audit_result={"issues": []},
        initial_letter="Dear Billing,",
        hipaa_auth_text="HIPAA",
        hospital_email="billing@hospital.example",
    )
    server.negotiation_service.api_key = ""
    payload = {
        "from": "billing@hospital.example",
        "subject": f"Re: Dispute [{neg['tracking_code']}]",
        "html": "<p>We received your dispute and are reviewing it.</p>",
        "message_id": "<wh-msg-1@hospital.example>",
    }
    first = client.post("/api/webhooks/inbound-email", json=payload)
    second = client.post("/api/webhooks/inbound-email", json=payload)
    assert first.status_code == 200 and first.json()["status"] == "processed"
    assert second.status_code == 200 and second.json()["status"] == "deduped"


