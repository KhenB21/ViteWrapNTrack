const TRACKING_UNAVAILABLE_MESSAGE = 'Delivery tracking link is not available. Please contact pensee@gmail.com.';

const DELIVERY_STATUSES = [
  'Scheduled',
  'Ready for Delivery',
  'Awaiting Pick-up',
  'Sent / Shipped',
  'Delivered',
  'Picked Up',
  'Failed Delivery',
];


// The tables and delivery modes are made by db/schema (001, 002, 009). Nothing to set up here.
async function ensureDeliverySchema() {}

// When an order reaches Ready for Delivery, its delivery moves from Pending to
// Ready for Delivery and the step is written to delivery_events (once).
async function initializeDeliveryForReadyOrder(db, orderRef, updatedBy = null, remarks = null) {
  const { rows } = await db.query(`
    UPDATE deliveries d SET status = 'Ready for Delivery', updated_at = now()
    FROM orders o
    WHERE d.order_id = o.id AND o.status = 'Ready for Delivery' AND d.status = 'Pending'
      AND (o.order_number = $1 OR ($2::bigint IS NOT NULL AND o.id = $2::bigint))
    RETURNING d.id, o.order_number AS order_id, d.status AS delivery_status`,
  [String(orderRef), /^\d+$/.test(String(orderRef)) ? String(orderRef) : null]);
  if (!rows.length) return null;
  const staff = Number.isInteger(Number(updatedBy)) && Number(updatedBy) > 0 ? Number(updatedBy) : null;
  await db.query(
    `INSERT INTO delivery_events (delivery_id, status, remarks, staff_id)
     SELECT $1, 'Ready for Delivery', $2, (SELECT id FROM staff WHERE id = $3)
     WHERE NOT EXISTS (SELECT 1 FROM delivery_events WHERE delivery_id = $1 AND status = 'Ready for Delivery')`,
    [rows[0].id, remarks || 'Order marked as Ready for Delivery', staff]);
  return rows[0];
}

module.exports = {
  DELIVERY_STATUSES,
  TRACKING_UNAVAILABLE_MESSAGE,
  ensureDeliverySchema,
  initializeDeliveryForReadyOrder,
};
