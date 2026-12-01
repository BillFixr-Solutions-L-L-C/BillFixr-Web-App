"""EOB (Explanation of Benefits) vs. Hospital Bill cross-reconciliation.

Compares what the insurer adjudicated on the EOB against what the hospital is
demanding on the patient's bill to catch:
1. Balance billing (provider demanding more than EOB patient responsibility)
2. Unapplied contractual write-offs / network discounts
3. Uncredited insurance payments
"""

from typing import Any, Dict, List


def reconcile_bill_with_eob(
    bill_data: Dict[str, Any],
    eob_data: Dict[str, Any],
    citations: Dict[str, str],
) -> List[Dict[str, Any]]:
    """Returns concrete, high-confidence audit findings where the bill disagrees with the EOB."""
    if not eob_data or not isinstance(eob_data, dict):
        return []

    findings: List[Dict[str, Any]] = []
    bill_total = float(bill_data.get("total_billed") or 0)
    raw_due = bill_data.get("patient_due")
    bill_due = float(raw_due) if raw_due is not None else bill_total
    bill_ins = float(bill_data.get("insurance_paid") or 0)

    eob_patient_resp = eob_data.get("patient_responsibility")
    if eob_patient_resp is not None:
        eob_resp = float(eob_patient_resp)
        excess = round(bill_due - eob_resp, 2)
        if excess > 1.0:
            findings.append({
                "id": "ISSUE-EOB-BALANCE-BILL",
                "type": "eob_balance_billing",
                "severity": "critical",
                "confidence": "high",
                "title": "Provider Bill Exceeds Insurer EOB Patient Responsibility",
                "description": (
                    f"The hospital statement demands ${bill_due:,.2f}, but the insurer's Explanation of Benefits "
                    f"(EOB) establishes patient responsibility at ${eob_resp:,.2f} (an excess of ${excess:,.2f})."
                ),
                "disputed_amount": excess,
                "recommendation": f"Demand immediate adjustment of the balance down to the EOB patient responsibility of ${eob_resp:,.2f}.",
                "remedy": f"Remove ${excess:,.2f} in excess charges above the EOB patient responsibility.",
                "statute": citations.get("nsa", "Standard billing correctness"),
                "source": "Insurer Explanation of Benefits (EOB)",
            })

    eob_writeoff = float(eob_data.get("contractual_adjustment") or eob_data.get("network_discount") or 0)
    if eob_writeoff > 1.0 and bill_total > 0:
        expected_max_after_writeoff = round(max(0.0, bill_total - eob_writeoff), 2)
        if bill_due > expected_max_after_writeoff + 1.0:
            unapplied = round(bill_due - expected_max_after_writeoff, 2)
            findings.append({
                "id": "ISSUE-EOB-WRITEOFF",
                "type": "eob_unapplied_adjustment",
                "severity": "critical",
                "confidence": "high",
                "title": "Unapplied Insurer Contractual Write-Off / Network Discount",
                "description": (
                    f"The EOB lists a contractual network write-off of ${eob_writeoff:,.2f} that does not "
                    f"appear to be fully reflected in the remaining balance of ${bill_due:,.2f}."
                ),
                "disputed_amount": min(unapplied, bill_due),
                "recommendation": f"Apply the ${eob_writeoff:,.2f} contractual write-off shown on the EOB.",
                "remedy": f"Credit the unapplied ${min(unapplied, bill_due):,.2f} contractual write-off.",
                "statute": citations.get("credit_balance", "Standard medical accounting practice"),
                "source": "Insurer Explanation of Benefits (EOB)",
            })

    eob_paid = float(eob_data.get("insurance_paid") or eob_data.get("plan_paid") or 0)
    if eob_paid > 1.0 and bill_ins + 1.0 < eob_paid:
        missing_credit = round(eob_paid - bill_ins, 2)
        findings.append({
            "id": "ISSUE-EOB-UNCREDITED-PAY",
            "type": "eob_uncredited_payment",
            "severity": "high",
            "confidence": "high",
            "title": "Uncredited Insurance Payment from EOB",
            "description": (
                f"The insurer EOB shows ${eob_paid:,.2f} paid to the provider, whereas the statement "
                f"credits only ${bill_ins:,.2f} (${missing_credit:,.2f} uncredited)."
            ),
            "disputed_amount": missing_credit,
            "recommendation": f"Post the missing ${missing_credit:,.2f} insurance payment shown on the EOB.",
            "remedy": f"Credit ${missing_credit:,.2f} in insurer payments already remitted.",
            "statute": citations.get("credit_balance", "Standard medical accounting practice"),
            "source": "Insurer Explanation of Benefits (EOB)",
        })

    return findings
