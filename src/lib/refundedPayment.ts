/**
 * Whether a payment was made and then given back in full.
 *
 * A refund leaves the record at `paid`, because the payment did happen and
 * the books must show both halves. So `status = 'paid'` alone does not mean
 * we hold the money. PostgREST cannot compare two columns, which is why
 * this is asked of the rows and not in the query.
 *
 * A part refund still counts as paid: the customer bought the bill for
 * less. A zero fee, covered by the commitment fee, was never refunded.
 */
export function isFullyRefunded(record: {
  amount?: number | string | null;
  refunded_amount?: number | string | null;
}): boolean {
  const amount = Math.round(Number(record.amount ?? 0) * 100);
  const refunded = Math.round(Number(record.refunded_amount ?? 0) * 100);
  return refunded > 0 && refunded >= amount;
}
