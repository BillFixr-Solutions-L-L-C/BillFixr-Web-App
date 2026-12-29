"""
Fee rules for BillFixr.

The engine does not take payments. The web app charges the client (Stripe) and tells the engine it was paid.
These values are defaults. The web app can pass its own completion fee rate for each case, for example from
its admin pricing settings, and the engine uses that instead.
"""

import math
import os
from typing import Optional

# Charged once, before the audit runs. Fixed, not tied to the bill.
COMMITMENT_FEE = float(os.getenv("COMMITMENT_FEE", "20"))

# Charged when the hospital has sent the revised bill: a share of savings, to the cent.
# 0.20 is the rate docs/FEES.md documents and the site quotes customers. It was 0.10 here, which meant a
# deploy that did not set COMPLETION_FEE_RATE charged half the documented fee and reported it as correct --
# the blueprints pin the env var, but a default that can only be wrong is not worth keeping as a safety net.
COMPLETION_FEE_RATE = float(os.getenv("COMPLETION_FEE_RATE", "0.20"))


def savings_amount(total_billed: float, settled_amount: float) -> float:
    """Savings = original billed charges minus the amount the hospital accepted."""
    return round(max(0.0, float(total_billed) - float(settled_amount)), 2)


def completion_fee(total_billed: float, settled_amount: float, rate: Optional[float] = None) -> float:
    """Completion fee = a share of savings (default 20%), to the cent.

    This must be the figure the web app charges (successFeeAmount in src/lib/successFee.ts). It used to round
    up to a whole dollar, so the client was told $26.00 and asked for $25.71. The arithmetic below is that
    function's, step for step: Python's round() settles half cents differently from JavaScript's Math.round().
    """
    savings = savings_amount(total_billed, settled_amount)
    applied_rate = COMPLETION_FEE_RATE if rate is None else float(rate)
    return math.floor(savings * applied_rate * 100 + 0.5) / 100
