/* ===========================================================================
   Order cancellation — payment rules
   ---------------------------------------------------------------------------
   Business rules (client feedback, Sept 2026):

   1. A fully paid order can NOT be cancelled. Only unpaid or partially paid
      (70% down payment settled) orders can.
   2. A down payment already received is NOT refunded when the order is
      cancelled. It is kept like a security deposit and is the only money from
      that order that counts as revenue — reported separately as revenue from
      cancelled orders (see services/salesMetrics.js and routes/analytics.js).
   3. Cancelling clears the order's accounts receivable: every invoice that has
      not been paid is voided, so nothing is left "outstanding" on an order that
      will never be fulfilled.

   There are three routes that can cancel an order (PUT /orders/:id,
   DELETE /orders/:id and PUT /order-management/orders/:id/status). All of them
   call checkCancellationGate() before, and settleInvoicesOnCancel() inside the
   same transaction as, the status change — so the rules cannot drift apart.
   =========================================================================== */

const { normalizeOrderStatus, isCancellable } = require('./orderStock');
const { getOrderPaymentState } = require('./orderPayments');

const toMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;

const isCancelStatus = (status) => normalizeOrderStatus(status) === 'cancelled';

/* Returns null when the move is allowed, or a reason string to reject it with.
   Only applies to moves INTO Cancelled; anything else passes through. */
async function checkCancellationGate(orderId, fromStatus, toStatus, client) {
  if (!isCancelStatus(toStatus) || isCancelStatus(fromStatus)) return null;

  if (!isCancellable(fromStatus)) {
    return `Order cannot be cancelled once it is "${fromStatus}". Cancellation is only possible up to Ready for Delivery.`;
  }

  const state = await getOrderPaymentState(orderId, client);
  if (state && state.fullyPaid) {
    return 'This order is already paid in full and can no longer be cancelled. '
      + 'Only unpaid or partially paid orders can be cancelled.';
  }
  return null;
}

/* Voids every unpaid invoice of the order (clearing its AR) and records the
   down payment that is being kept. Must run inside the caller's transaction,
   BEFORE the order is archived out of `orders`. */
async function settleInvoicesOnCancel(orderRef, client, userId = null) {
  const { rows: found } = await client.query(
    'SELECT id FROM orders WHERE order_number = $1 OR ($2::bigint IS NOT NULL AND id = $2::bigint) LIMIT 1',
    [String(orderRef), /^\d+$/.test(String(orderRef)) ? String(orderRef) : null]);
  if (!found.length) return { retainedDeposit: 0 };
  const orderId = found[0].id;

  // Unpaid invoices are voided. Paid ones stay PAID: that money is kept, not refunded.
  await client.query(`
    UPDATE invoices SET status = 'CANCELLED', cancelled_at = now(), updated_at = now()
    WHERE order_id = $1 AND status NOT IN ('PAID', 'CANCELLED')`, [orderId]);

  const paid = await client.query(`
    SELECT COALESCE(SUM(p.amount), 0) AS paid
    FROM payments p JOIN invoices i ON i.id = p.invoice_id
    WHERE i.order_id = $1 AND i.status = 'PAID'`, [orderId]);
  return { retainedDeposit: toMoney(paid.rows[0].paid), userId };
}

module.exports = {
  isCancelStatus,
  checkCancellationGate,
  settleInvoicesOnCancel,
};
