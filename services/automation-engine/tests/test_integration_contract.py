"""Behaviour the web app relies on when it calls the engine."""

import server
from fastapi.testclient import TestClient

client = TestClient(server.app)

AUDIT = {
    "provider_name": "Example Community Health Center", "patient_name": "Jordan Example", "account_number": "INT-1",
    "total_billed": 2000.50, "patient_due": 2000.50, "issues": [],
}


def _start(**extra):
    body = {"audit_result": AUDIT, "initial_offer": 149.99, "hospital_email": "billing@hospital.example", **extra}
    return client.post("/api/negotiations/start", json=body)


def test_api_key_is_required_when_configured(monkeypatch):
    monkeypatch.setattr(server, "ENGINE_API_KEY", "secret-key")
    assert client.get("/api/negotiations").status_code == 401
    assert client.get("/api/negotiations", headers={"X-API-Key": "wrong"}).status_code == 401
    assert client.get("/api/negotiations", headers={"X-API-Key": "secret-key"}).status_code == 200
    assert client.get("/api/health").status_code == 200  # the health check stays open


def test_start_without_commitment_creates_nothing():
    before = len(client.get("/api/negotiations").json()["negotiations"])
    resp = _start(commitment_paid=False)
    assert resp.status_code == 400
    assert len(client.get("/api/negotiations").json()["negotiations"]) == before


def test_fees_endpoint_reports_the_defaults():
    fees = client.get("/api/fees").json()
    assert fees["commitment_fee"] == 20.0
    assert fees["completion_fee_rate"] == 0.20


def test_a_case_started_without_a_rate_reports_the_one_it_will_be_quoted_at():
    # The web app charges the rate it reads here, so an unset one would
    # leave it to use whatever the admin setting says by then.
    from database import NegotiationRepository

    neg_id = _start(commitment_paid=True).json()["id"]
    assert client.get(f"/api/negotiations/{neg_id}").json()["completion_fee_rate"] == 0.20

    # A row from before the rate was recorded.
    NegotiationRepository.update_fields(neg_id, completion_fee_rate=None)
    assert client.get(f"/api/negotiations/{neg_id}").json()["completion_fee_rate"] == 0.20


def test_case_fee_rate_and_payment_references_are_kept():
    started = _start(commitment_paid=True, commitment_payment_ref="pi_commit_1", completion_fee_rate=0.30).json()
    assert started["commitment_payment_ref"] == "pi_commit_1"
    neg_id = started["id"]
    client.post(f"/api/negotiations/{neg_id}/accept", json={"accepted_amount": 149.99})
    client.post(
        f"/api/negotiations/{neg_id}/reply/upload",
        # A revised bill that actually carries the agreed figure.
        #
        # This fixture used to read "Revised itemized bill attached." --
        # a sentence with no bill in it -- and the test passed, because
        # the amount check only ran when a PDF was attached. So the one
        # path where a customer is asked for money was the path with
        # nothing verified, and the suite agreed with it. See
        # test_a_promise_is_not_a_bill.py.
        data={
            "reply_type": "revised_bill",
            "reply_text": (
                "Revised itemized statement\n"
                "Account #: ACC-INT-1\n"
                "Adjustments applied as agreed.\n"
                "Balance Due: $149.99\n"
            ),
        },
    )
    neg = client.get(f"/api/negotiations/{neg_id}").json()
    assert neg["status"] == "AWAITING_COMPLETION_FEE"
    # 0.30, not the 0.20 default, so this still fails if the per-case rate is ignored.
    assert neg["completion_fee"] == 555.15  # 30% of 1,850.51

    paid = client.post(f"/api/negotiations/{neg_id}/pay/completion", json={"payment_reference": "pi_done_1"})
    assert paid.status_code == 200
    assert paid.json()["negotiation"]["completion_payment_ref"] == "pi_done_1"
