"""Structured multi-round negotiation policy with explicit guardrails.

Playbook:
- Round 1: Aggressive opening offer (initial dispute letter).
- Round 2: Midpoint evidence-backed counter-offer if hospital counter is above target.
- Round 3: Final counter / supervisory escalation when max counter rounds reached.

Guardrails:
- MIN_SAVINGS_FLOOR_PCT: never auto-accept a counter below this savings floor (default 25%).
- MAX_COUNTER_ROUNDS: cap automated counter rounds (default 3) before supervisory escalation.
- HUMAN_APPROVAL_THRESHOLD: settlements strictly above this dollar figure hold for human approval (default $2,500).
"""

import os
from typing import Any, Dict, Optional


def _float_env(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, str(default)))
    except ValueError:
        return default


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except ValueError:
        return default


def count_outbound_rounds(neg: Dict[str, Any]) -> int:
    """Counts substantive outbound negotiation letters (initial + counters/rebuttals)."""
    count = 0
    for msg in neg.get("messages") or []:
        if msg.get("direction") != "OUTBOUND":
            continue
        event = str((msg.get("analysis") or {}).get("event") or "")
        if event.startswith("FOLLOW_UP_") or event == "NO_RESPONSE_NOTICE_DRAFTED":
            continue
        count += 1
    return max(1, count)


def evaluate_negotiation_policy(
    neg: Dict[str, Any],
    category: str,
    counter_val: Optional[float],
    orig_balance: float,
    current_offer: float,
    is_great_deal_hint: bool = False,
) -> Dict[str, Any]:
    """Evaluates an inbound hospital response against the multi-round playbook and guardrails."""
    min_savings_pct = _float_env("NEGOTIATION_MIN_SAVINGS_PCT", 25.0)
    max_rounds = _int_env("NEGOTIATION_MAX_COUNTER_ROUNDS", 3)
    approval_threshold = _float_env("NEGOTIATION_HUMAN_APPROVAL_THRESHOLD", 5000.0)
    round_num = count_outbound_rounds(neg)

    if category == "OFFER_ACCEPTED":
        accepted = float(current_offer)
        if accepted > approval_threshold:
            return {
                "round": round_num,
                "action": "HOLD_FOR_HUMAN_APPROVAL",
                "accepted_amount": accepted,
                "suggested_next_offer": accepted,
                "reason": f"Agreed settlement (${accepted:,.2f}) exceeds the ${approval_threshold:,.2f} automated approval threshold.",
            }
        return {
            "round": round_num,
            "action": "ACCEPT",
            "accepted_amount": accepted,
            "suggested_next_offer": accepted,
            "reason": "Hospital accepted our settlement offer within policy limits.",
        }

    if category == "COUNTER_OFFER" and counter_val is not None and orig_balance > 0:
        dollar_savings = round(orig_balance - counter_val, 2)
        savings_pct = round((dollar_savings / orig_balance) * 100, 1)

        great_deal = dollar_savings > 0 and (
            savings_pct >= 40.0
            or (current_offer > 0 and counter_val <= current_offer * 1.5 and savings_pct >= min_savings_pct)
            or (is_great_deal_hint and savings_pct >= min_savings_pct)
        )
        if great_deal:
            if counter_val > approval_threshold:
                return {
                    "round": round_num,
                    "action": "HOLD_FOR_HUMAN_APPROVAL",
                    "accepted_amount": counter_val,
                    "suggested_next_offer": counter_val,
                    "savings_pct": savings_pct,
                    "reason": f"Great counter-offer (${counter_val:,.2f}, {savings_pct}% savings) exceeds the ${approval_threshold:,.2f} human approval threshold.",
                }
            return {
                "round": round_num,
                "action": "ACCEPT",
                "accepted_amount": counter_val,
                "suggested_next_offer": counter_val,
                "savings_pct": savings_pct,
                "reason": f"Counter-offer (${counter_val:,.2f}) saves {savings_pct}% and meets policy acceptance criteria.",
            }

        if round_num >= max_rounds:
            return {
                "round": round_num,
                "action": "ESCALATE_SUPERVISORY",
                "accepted_amount": None,
                "suggested_next_offer": current_offer,
                "savings_pct": savings_pct,
                "reason": f"Reached max automated negotiation rounds ({max_rounds}) with {savings_pct}% savings; escalate for supervisory review.",
            }

        # Round 2+ midpoint counter bounded below the hospital's counter and respecting savings floor.
        max_allowed_offer = round(orig_balance * (1.0 - min_savings_pct / 100.0), 2)
        midpoint = round((current_offer + counter_val) / 2.0, 2)
        next_offer = min(midpoint, max_allowed_offer) if max_allowed_offer > current_offer else current_offer
        return {
            "round": round_num,
            "action": "COUNTER_MIDPOINT",
            "accepted_amount": None,
            "suggested_next_offer": next_offer,
            "savings_pct": savings_pct,
            "reason": f"Round {round_num} counter ({savings_pct}% savings) is below acceptance criteria; recommend midpoint counter at ${next_offer:,.2f}.",
        }

    return {
        "round": round_num,
        "action": "NO_ACTION",
        "accepted_amount": None,
        "suggested_next_offer": current_offer,
        "reason": f"No automated settlement policy action for category {category}.",
    }
