"""Comprehensive tests for the 10/10 upgrades:
- CMS MPFS/OPPS/CLFS + GPCI locality + NCCI PTP + MUE + USPSTF preventive + modifier bypass
- EOB vs. Bill cross-reconciliation
- HRSA FQHC & IRS 501(c)(3) provider eligibility registry
- DB-backed reply-verified provider contacts + dedicated domain crawl
- Multi-channel e-Fax (Phaxio) & Certified Mail (Lob) fallback dispatch
- Structured multi-round negotiation policy guardrails
- Structural revised-bill balance & account verification
"""

from unittest.mock import patch

from fastapi.testclient import TestClient

import server
from database import NegotiationRepository
from engine.audit_engine import BillAuditor
from engine.cms_tables import cms_tables
from engine.contact_finder import ProviderContactFinder
from engine.contact_search import crawl_provider_domain
from engine.negotiation_policy import evaluate_negotiation_policy
from engine.revised_bill import check_revised_bill


def test_cms_gpci_ncci_ptp_mue_and_modifier_bypass():
    # GPCI locality adjusts NY higher than TN
    ny_rate = cms_tables.rate_for("83036", "100 Main St, New York, NY 10001")
    tn_rate = cms_tables.rate_for("83036", "100 Main St, Nashville, TN 37208")
    assert ny_rate and tn_rate and ny_rate["rate"] > tn_rate["rate"]

    auditor = BillAuditor()
    # 1) NCCI PTP conflict (80053 + 80048) + MUE violation (83036 qty=3, max=1) + USPSTF preventive (77067)
    bill = {
        "provider_name": "Metro Hospital",
        "date_of_service": "2026-08-01",
        "total_billed": 1500.0,
        "patient_due": 1500.0,
        "is_itemized": True,
        "line_items": [
            {"line_id": "L1", "date": "2026-08-01", "cpt_code": "80053", "description": "Comprehensive Metabolic Panel", "quantity": 1, "charge_amount": 300.0},
            {"line_id": "L2", "date": "2026-08-01", "cpt_code": "80048", "description": "Basic Metabolic Panel", "quantity": 1, "charge_amount": 200.0},
            {"line_id": "L3", "date": "2026-08-01", "cpt_code": "83036", "description": "Hemoglobin A1C", "quantity": 3, "charge_amount": 300.0},
            {"line_id": "L4", "date": "2026-08-01", "cpt_code": "77067", "description": "Screening Mammography", "quantity": 1, "charge_amount": 700.0},
        ],
    }
    audit = auditor.audit_bill(bill)
    types = {i["type"] for i in audit["issues"]}
    assert "unbundling" in types  # 80048 bundled into 80053
    assert "mue_unit_violation" in types  # 83036 qty 3 > max 1
    assert "aca_preventive_protection" in types  # 77067 USPSTF Grade A/B

    # 2) Modifier -57 bypasses 99214 pre-op global surgery bundling
    bill_with_mod = {
        "provider_name": "Metro Hospital",
        "date_of_service": "2026-08-01",
        "total_billed": 5300.0,
        "patient_due": 5300.0,
        "is_itemized": True,
        "line_items": [
            {"line_id": "L1", "date": "2026-08-01", "cpt_code": "99214-57", "description": "Pre-op eval", "quantity": 1, "charge_amount": 300.0},
            {"line_id": "L2", "date": "2026-08-01", "cpt_code": "47562", "description": "Laparoscopic cholecystectomy", "quantity": 1, "charge_amount": 5000.0},
        ],
    }
    audit_mod = auditor.audit_bill(bill_with_mod)
    assert not any(i["type"] == "unbundling" and i.get("cpt_code") == "99214" for i in audit_mod["issues"])


def test_eob_cross_reconciliation_flags_balance_billing_and_unapplied_writeoff():
    auditor = BillAuditor()
    bill = {
        "provider_name": "General Hospital",
        "total_billed": 2000.0,
        "insurance_paid": 400.0,
        "patient_due": 1200.0,
        "is_itemized": True,
        "line_items": [
            {"line_id": "L1", "date": "2026-08-01", "cpt_code": "99284", "description": "ER Visit", "quantity": 1, "charge_amount": 2000.0}
        ],
    }
    eob = {
        "patient_responsibility": 250.0,
        "contractual_adjustment": 1000.0,
        "insurance_paid": 750.0,
    }
    audit = auditor.audit_bill(bill, eob_data=eob)
    types = {i["type"] for i in audit["issues"]}
    assert "eob_balance_billing" in types
    assert "eob_unapplied_adjustment" in types
    assert "eob_uncredited_payment" in types


def test_db_verified_provider_contact_and_domain_crawl(monkeypatch):
    NegotiationRepository.record_verified_provider_contact(
        provider_name="Pinecrest Regional Medical Center",
        billing_email="patientbilling@pinecrest.org",
        source="reply_verified",
    )
    monkeypatch.setattr("engine.nppes.resolve", lambda *_a, **_k: [])
    monkeypatch.setattr("engine.contact_search.search_emails", lambda *_a, **_k: {})

    contact = ProviderContactFinder().find_contact("Pinecrest Regional Medical Center", "Nashville, TN")
    assert contact.billing_email == "patientbilling@pinecrest.org"
    assert contact.verification_status == "verified"

    # Dedicated domain crawl finds role email and skips placeholders / personal addresses
    monkeypatch.delenv("CONTACT_SEARCH_DISABLED", raising=False)
    with patch("engine.contact_search._is_public_url", return_value=True), \
         patch(
             "engine.contact_search._fetch_page",
             return_value="<html>youremail@pinecrest.org john.smith@pinecrest.org billing@pinecrest.org</html>",
         ):
        crawled = crawl_provider_domain("https://pinecrest.org/billing", max_pages=1)
    assert crawled["billing"].email == "billing@pinecrest.org"
    assert crawled["billing"].confirmed is True


def test_multi_channel_efax_and_certified_mail_endpoints():
    client = TestClient(server.app)
    neg = NegotiationRepository.create_negotiation(
        provider_name="No-Email Hospital",
        patient_name="Jane Doe",
        account_number="ACC-MC1",
        total_billed=1200.0,
        patient_due=1200.0,
        initial_offer=400.0,
        audit_result={"issues": []},
        initial_letter="Dear Billing, please review Account #ACC-MC1.",
        hipaa_auth_text="HIPAA",
        hospital_email="billing@hospital.example",
    )

    fax_resp = client.post(
        f"/api/negotiations/{neg['id']}/dispatch-fallback",
        json={"channel": "efax", "fax_number": "615-555-0199"},
    )
    assert fax_resp.status_code == 200
    assert fax_resp.json()["receipt"]["channel"] == "efax"
    assert fax_resp.json()["receipt"]["to"] == "+16155550199"

    mail_resp = client.post(
        f"/api/negotiations/{neg['id']}/dispatch-fallback",
        json={"channel": "certified_mail", "mailing_address": "100 Billing Way, Nashville, TN 37208"},
    )
    assert mail_resp.status_code == 200
    assert mail_resp.json()["receipt"]["channel"] == "certified_mail"


def test_multi_channel_fails_loudly_with_503_when_unconfigured_outside_testing(monkeypatch):
    from engine.multi_channel import multi_channel_dispatcher

    client = TestClient(server.app)
    neg = NegotiationRepository.create_negotiation(
        provider_name="No-Email Hospital",
        patient_name="Jane Doe",
        account_number="ACC-MC-PROD",
        total_billed=1200.0,
        patient_due=1200.0,
        initial_offer=400.0,
        audit_result={"issues": []},
        initial_letter="Dear Billing, please review Account #ACC-MC-PROD.",
        hipaa_auth_text="HIPAA",
        hospital_email="billing@hospital.example",
    )

    monkeypatch.setattr(multi_channel_dispatcher, "_is_testing", lambda: False)
    monkeypatch.delenv("PHAXIO_API_KEY", raising=False)
    monkeypatch.delenv("PHAXIO_API_SECRET", raising=False)
    monkeypatch.delenv("LOB_API_KEY", raising=False)
    monkeypatch.delenv("RETURN_ADDRESS_LINE1", raising=False)

    fax_resp = client.post(
        f"/api/negotiations/{neg['id']}/dispatch-fallback",
        json={"channel": "efax", "fax_number": "615-555-0199"},
    )
    assert fax_resp.status_code == 503
    assert "PHAXIO_API_KEY" in fax_resp.json()["detail"]

    mail_resp = client.post(
        f"/api/negotiations/{neg['id']}/dispatch-fallback",
        json={"channel": "certified_mail", "mailing_address": "100 Billing Way, Nashville, TN 37208"},
    )
    assert mail_resp.status_code == 503
    assert "LOB_API_KEY" in mail_resp.json()["detail"]

    # Even with LOB_API_KEY set, missing RETURN_ADDRESS_* must fail with 503 rather than use a fake address.
    monkeypatch.setenv("LOB_API_KEY", "test_lob_key")
    no_return_resp = client.post(
        f"/api/negotiations/{neg['id']}/dispatch-fallback",
        json={"channel": "certified_mail", "mailing_address": "100 Billing Way, Nashville, TN 37208"},
    )
    assert no_return_resp.status_code == 503
    assert "RETURN_ADDRESS" in no_return_resp.json()["detail"]

    # With return address set, an incomplete destination address must fail with 400 (not default to TN/00000).
    monkeypatch.setenv("RETURN_ADDRESS_LINE1", "200 Real Ave")
    monkeypatch.setenv("RETURN_ADDRESS_CITY", "Austin")
    monkeypatch.setenv("RETURN_ADDRESS_STATE", "TX")
    monkeypatch.setenv("RETURN_ADDRESS_ZIP", "78701")
    bad_addr_resp = client.post(
        f"/api/negotiations/{neg['id']}/dispatch-fallback",
        json={"channel": "certified_mail", "mailing_address": "Somewhere"},
    )
    assert bad_addr_resp.status_code == 400


def test_multi_round_negotiation_policy_guardrails():
    neg_round1 = {"messages": [{"direction": "OUTBOUND", "analysis": {}}]}
    # Settlement above $5,000 threshold holds for human approval
    hold = evaluate_negotiation_policy(neg_round1, "OFFER_ACCEPTED", None, orig_balance=15000.0, current_offer=5200.0)
    assert hold["action"] == "HOLD_FOR_HUMAN_APPROVAL"

    # Weak counter in round 1 produces midpoint counter
    mid = evaluate_negotiation_policy(neg_round1, "COUNTER_OFFER", 900.0, orig_balance=1000.0, current_offer=400.0)
    assert mid["action"] == "COUNTER_MIDPOINT"
    assert 400.0 < mid["suggested_next_offer"] < 900.0

    # Round 3+ escalates for supervisory review
    neg_round3 = {"messages": [{"direction": "OUTBOUND", "analysis": {}} for _ in range(3)]}
    esc = evaluate_negotiation_policy(neg_round3, "COUNTER_OFFER", 900.0, orig_balance=1000.0, current_offer=400.0)
    assert esc["action"] == "ESCALATE_SUPERVISORY"


def test_structural_revised_bill_rejects_wrong_final_balance_or_account():
    # Agreed amount $175.00 appears as an adjustment, but final Balance Due is still $1,800.00 -> MUST FAIL!
    tricky = "Account #: ACC-77\nAdjustment: $175.00\nBalance Due: $1,800.00"
    res = check_revised_bill(tricky, 175.0, expected_account="ACC-77")
    assert res["passed"] is False
    assert res["extracted_balance_due"] == 1800.0

    # Wrong account number -> flagged in account_matches!
    wrong_acc = "Account #: ACC-999\nAgreed Settlement: $175.00\nBalance Due: $0.00"
    res_acc = check_revised_bill(wrong_acc, 175.0, expected_account="ACC-77")
    assert res_acc["account_matches"] is False

    # Valid revised bill with matching account and $0.00 remaining balance -> PASSES!
    valid = "Account #: ACC-77\nSettlement Paid: $175.00\nBalance Due: $0.00"
    res_ok = check_revised_bill(valid, 175.0, expected_account="ACC-77")
    assert res_ok["passed"] is True
