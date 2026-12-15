// Shared order helpers on the new tables (orders, order_items, deliveries,
// order_status_history). Every route that makes or moves an order uses these,
// so the rules live in one place.
const pool = require('../config/db');
const { splitAddress } = require('./customers');
const { toStaffId } = require('./stock');

// "#CO20261215-224501-AB12CD" in Philippine time (same format as before).
function newOrderNumber() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  const rand = Math.random().toString(36).substring(2, 8).toUpperCase().padEnd(6, '0');
  return `#CO${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}${parts.second}-${rand}`;
}

// Finds an order by its number ("#CO...") or its numeric id. Returns the orders row or null.
async function findOrder(ref, client = pool, { lock = false } = {}) {
  if (ref === undefined || ref === null || ref === '') return null;
  const text = String(ref);
  const { rows } = await client.query(
    `SELECT * FROM orders WHERE order_number = $1 OR ($2::bigint IS NOT NULL AND id = $2::bigint)
     ORDER BY (order_number = $1) DESC LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`,
    [text, /^\d+$/.test(text) ? text : null]);
  return rows[0] || null;
}

// Order lines with product info, in the old field names.
async function orderLines(orderId, client = pool) {
  const { rows } = await client.query(
    `SELECT oi.id AS line_id, p.sku, p.id AS product_db_id, p.name, p.name AS product_name, p.description,
            oi.quantity, oi.unit_price, oi.unit_cost AS cost_price,
            (oi.unit_price * oi.quantity)::numeric(12,2) AS total_price,
            CASE WHEN oi.unit_price > 0 THEN ROUND(100 * (oi.unit_price - COALESCE(oi.unit_cost, 0)) / oi.unit_price, 2) ELSE 0 END AS profit_margin,
            p.image_url, NULL AS image_data, p.uom
     FROM order_items oi JOIN products p ON p.id = oi.product_id
     WHERE oi.order_id = $1 ORDER BY oi.id`, [orderId]);
  return rows;
}

// Looks up products by sku (or by name when only a name is given).
// items: [{ sku?, itemName?, quantity }] -> [{ productId, sku, name, quantity, price, cost, stock }]
async function resolveItems(items, client = pool) {
  const out = [];
  for (const raw of items || []) {
    const qty = Number(raw.quantity);
    const key = raw.sku || raw.product_id || raw.itemName || raw.name;
    if (!key || !Number.isInteger(qty) || qty <= 0) {
      const err = new Error('Each product must have a valid SKU and quantity');
      err.status = 400;
      throw err;
    }
    const { rows } = await client.query(
      `SELECT id, sku, name, selling_price, cost_price, stock_on_hand FROM products
       WHERE sku = $1 OR (name = $1 AND $2) ORDER BY (sku = $1) DESC LIMIT 1`,
      [String(key), !raw.sku && !raw.product_id]);
    if (!rows.length) {
      const err = new Error(`Product with SKU '${key}' not found in inventory.`);
      err.status = 400;
      throw err;
    }
    const p = rows[0];
    out.push({ productId: p.id, sku: p.sku, name: p.name, quantity: qty,
      price: Number(p.selling_price) || 0, cost: p.cost_price == null ? null : Number(p.cost_price), stock: Number(p.stock_on_hand) });
  }
  return out;
}

async function insertItems(client, orderId, items) {
  for (const it of items) {
    await client.query(
      'INSERT INTO order_items (order_id, product_id, quantity, unit_price, unit_cost) VALUES ($1, $2, $3, $4, $5)',
      [orderId, it.productId, it.quantity, it.price, it.cost]);
  }
}

// The ship-to snapshot. address may be a one-line string or { street, barangay, city, province, postal_code }.
async function saveDelivery(client, orderId, customerId, { name, phone, address } = {}) {
  let parts = typeof address === 'string' ? splitAddress(address) : (address || {});
  if (!parts.street && !parts.city) {
    const { rows } = await client.query(
      'SELECT street, barangay, city, province, postal_code FROM customer_addresses WHERE customer_id = $1 AND is_default', [customerId]);
    if (rows.length) parts = rows[0];
  }
  const who = await client.query('SELECT full_name, phone FROM customers WHERE id = $1', [customerId]);
  const recipient = name || who.rows[0]?.full_name || 'Customer';
  await client.query(
    `INSERT INTO deliveries (order_id, recipient_name, recipient_phone, street, barangay, city, province, postal_code, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Pending')
     ON CONFLICT (order_id) DO UPDATE SET recipient_name = EXCLUDED.recipient_name,
       recipient_phone = COALESCE(EXCLUDED.recipient_phone, deliveries.recipient_phone),
       street = EXCLUDED.street, barangay = EXCLUDED.barangay, city = EXCLUDED.city,
       province = EXCLUDED.province, postal_code = EXCLUDED.postal_code, updated_at = now()`,
    [orderId, recipient, phone || who.rows[0]?.phone || null, parts.street || '-', parts.barangay || null,
      parts.city || null, parts.province || null, parts.postal_code || null]);
}

async function addHistory(client, orderId, fromStatus, toStatus, staffId, note) {
  await client.query(
    'INSERT INTO order_status_history (order_id, from_status, to_status, staff_id, note) VALUES ($1, $2, $3, $4, $5)',
    [orderId, fromStatus || null, toStatus, toStaffId(staffId), note || null]);
}

/**
 * Creates an order with its lines, delivery row and first history entry.
 * Must run inside the caller's transaction.
 */
async function createOrder(client, o) {
  const items = o.items || [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const number = attempt === 0 && o.orderNumber ? o.orderNumber : newOrderNumber();
    const exists = await client.query('SELECT 1 FROM orders WHERE order_number = $1', [number]);
    if (exists.rows.length) continue;
    const { rows } = await client.query(
      `INSERT INTO orders (order_number, customer_id, bundle_id, source, order_type, status, number_of_boxes,
                           event_date, expected_delivery_on, personalized_letter, special_instructions, styling,
                           payment_method, payment_type, account_name, staff_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [number, o.customerId, o.bundleId || null, o.source || 'staff', o.orderType || null, o.status || 'Order Placed',
        o.boxes || 1, o.eventDate || null, o.expectedDelivery || null, o.letter || null, o.remarks || null, o.styling || null,
        o.paymentMethod || null, o.paymentType || null, o.accountName || null, toStaffId(o.staffId)]);
    const order = rows[0];
    await insertItems(client, order.id, items);
    await saveDelivery(client, order.id, o.customerId, o.shipTo);
    await addHistory(client, order.id, null, order.status, o.staffId, o.note || 'Order created');
    return order;
  }
  throw new Error('Could not make a unique order number');
}

// Finds the customer for a staff-made order (by id, email or phone) or adds a new one.
async function findOrAddCustomer(client, { customerId, name, email, phone, telephone, address }) {
  if (customerId) {
    const { rows } = await client.query('SELECT id FROM customers WHERE id = $1', [customerId]);
    if (!rows.length) {
      const err = new Error('Selected customer was not found');
      err.status = 400;
      throw err;
    }
    return rows[0].id;
  }
  const digits = String(phone || '').replace(/\D/g, '');
  const found = await client.query(
    `SELECT id FROM customers
     WHERE ($1 <> '' AND lower(email) = lower($1))
        OR ($2 <> '' AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $2)
     ORDER BY (lower(email) = lower($1)) DESC LIMIT 1`, [email || '', digits]);
  if (found.rows.length) return found.rows[0].id;
  const made = await client.query(
    `INSERT INTO customers (full_name, email, phone, telephone, status) VALUES ($1, $2, $3, $4, 'Active') RETURNING id`,
    [name || 'Customer', email || null, phone || null, telephone || null]);
  if (address) {
    const parts = typeof address === 'string' ? splitAddress(address) : address;
    if (parts.street || parts.city) {
      await client.query(
        `INSERT INTO customer_addresses (customer_id, street, barangay, city, province, postal_code, is_default)
         VALUES ($1, COALESCE($2, '-'), $3, COALESCE($4, '-'), $5, $6, true)`,
        [made.rows[0].id, parts.street, parts.barangay, parts.city, parts.province, parts.postal_code]);
    }
  }
  return made.rows[0].id;
}

const VALID_STATUSES = ['Pending', 'Order Placed', 'Order Paid', 'To Be Packed', 'Ready for Delivery',
  'Order Shipped Out', 'Order Received', 'Completed', 'Cancelled'];

// Old spellings the apps may still send.
function canonicalStatus(status) {
  const n = String(status || '').toLowerCase().replace(/[\s-]/g, '');
  const map = { tobepack: 'To Be Packed', readyfordeliver: 'Ready for Delivery', enroute: 'Order Shipped Out' };
  return map[n] || VALID_STATUSES.find((v) => v.toLowerCase().replace(/[\s-]/g, '') === n) || null;
}

function fail(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  return err;
}

/**
 * Moves an order to a new status with every rule that goes with it:
 * payment and cancel checks, stock out/back, voiding invoices on cancel,
 * the delivery step, the history row and archiving Completed/Cancelled orders.
 * Must run inside the caller's transaction. Returns { order, archived, retainedDeposit }.
 */
async function changeOrderStatus(client, order, toStatusRaw, { staffId = null, note = null } = {}) {
  // Loaded here to avoid a require loop (these services require nothing from this file).
  const { checkPaymentGate } = require('./orderPayments');
  const { checkCancellationGate, settleInvoicesOnCancel } = require('./orderCancellation');
  const { applyStatusStockChange } = require('./orderStock');
  const { initializeDeliveryForReadyOrder } = require('./deliveryService');

  const toStatus = canonicalStatus(toStatusRaw);
  if (!toStatus) throw fail('Invalid status');
  const fromStatus = order.status;
  if (fromStatus === toStatus) return { order, archived: false, retainedDeposit: 0 };

  const payBlock = await checkPaymentGate(order.id, fromStatus, toStatus, client);
  if (payBlock) throw fail(payBlock);
  const cancelBlock = await checkCancellationGate(order.id, fromStatus, toStatus, client);
  if (cancelBlock) throw fail(cancelBlock);

  const archive = toStatus === 'Completed' || toStatus === 'Cancelled';
  const { rows } = await client.query(
    `UPDATE orders SET status = $2, updated_at = now(),
            received_at = CASE WHEN $2 = 'Order Received' THEN COALESCE(received_at, now()) ELSE received_at END,
            archived_at = CASE WHEN $3 THEN COALESCE(archived_at, now()) ELSE archived_at END
     WHERE id = $1 RETURNING *`, [order.id, toStatus, archive]);
  await addHistory(client, order.id, fromStatus, toStatus, staffId, note);
  await applyStatusStockChange(client, order.id, fromStatus, toStatus, toStaffId(staffId));

  let retainedDeposit = 0;
  if (toStatus === 'Cancelled') {
    ({ retainedDeposit } = await settleInvoicesOnCancel(order.id, client, staffId));
    await client.query(`UPDATE deliveries SET status = 'Cancelled', updated_at = now()
                        WHERE order_id = $1 AND status IN ('Pending', 'Scheduled', 'Ready for Delivery', 'Awaiting Pick-up')`, [order.id]);
  }
  if (toStatus === 'Ready for Delivery') {
    await initializeDeliveryForReadyOrder(client, order.id, staffId, note || 'Order marked as Ready for Delivery');
  }
  return { order: rows[0], archived: archive, retainedDeposit };
}

module.exports = { VALID_STATUSES, canonicalStatus, changeOrderStatus, fail, newOrderNumber, findOrder, orderLines, resolveItems, insertItems, saveDelivery, addHistory, createOrder, findOrAddCustomer };
