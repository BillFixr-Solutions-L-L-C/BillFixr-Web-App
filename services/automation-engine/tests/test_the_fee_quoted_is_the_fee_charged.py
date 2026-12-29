"""The fee in the client's notice is the fee the web app charges.

The engine rounded up to a whole dollar and the web app charged to the
cent, so one bill was quoted at $26.00 and charged at $25.71.
"""

import pytest

from engine.payments import completion_fee


# The same table is in src/lib/successFee.test.ts; change one and the other
# must follow. 0.50 and 0.10 at 25% land on half a cent, where Python's
# round() and JavaScript's Math.round() disagree.
@pytest.mark.parametrize(
    "saving, percentage, fee",
    [
        (128.53, 20, 25.71),
        (1850.51, 30, 555.15),
        (0.50, 25, 0.13),
        (0.10, 25, 0.03),
        (1500.00, 20, 300.00),
        (0.01, 20, 0.00),
    ],
)
def test_the_fee_is_exact_to_the_cent(saving, percentage, fee):
    assert completion_fee(saving, 0.0, percentage / 100) == fee
