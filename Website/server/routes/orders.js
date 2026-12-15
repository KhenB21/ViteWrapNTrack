const express = require('express');
// Use centralized pooled connection
const pool = require('../config/db');
const jwt = require('jsonwebtoken');
const NotificationService = require('../services/notificationService');
const { hasStockDeducted, isCancellable, deductOrderStock, restoreOrderStock, getOrderLines } = require('../services/orderStock');
const { checkCancellationGate } = require('../services/orderCancellation');
const L = require('../db/legacy');
const {
  findOrder, orderLines, resolveItems, insertItems, saveDelivery, createOrder, findOrAddCustomer,
  changeOrderStatus, canonicalStatus, fail,
} = require('../services/orders');

// Packer is a read-only role: it can view orders but must not edit or cancel them.
const blockPacker = (req, res, next) => {
  if (req.user?.role === 'packer') {
    return res.status(403).json({ success: false, message: 'Packer role is read-only. This operation is not allowed.' });
  }
  next();
};
// dotenv is loaded once at startup in index.js — no second call needed here.

const router = express.Router();
// Embed a lightweight build signature (update manually when deploying)
const ORDERS_ROUTE_BUILD = 'orders-route-build:2025-09-12-01';

router.get('/_version', (req,res)=>{
  res.json({ route: 'orders', build: ORDERS_ROUTE_BUILD });
});

// Middleware to verify JWT token
const verifyToken = (req, res, next) => {
  const authHeader = req.headers.authorization;
  
  if (!authHeader) {
    return res.status(401).json({
      success: false,
      message: 'No token provided'
    });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'Invalid token'
    });
  }
};

// Apply authentication middleware to all routes
router.use(verifyToken);


// One order in the old shape (orders view + delivery fields).
async function legacyOrder(orderDbId, db = pool) {
  const { rows } = await db.query(`SELECT * FROM ${L.orders} o WHERE o.order_db_id = $1`, [orderDbId]);
  return rows[0] || null;
}

const sendError = (res, error, fallback) => {
  const status = error.status || error.statusCode;
  if (status && status < 500) return res.status(status).json({ error: error.message, message: error.message });
  console.error(fallback, error);
  return res.status(500).json({ error: fallback, details: error.message });
};

// Get all current (not archived) orders with their products
router.get('/', async (req, res) => {
  try {
    const { rows: orders } = await pool.query(
      `SELECT * FROM ${L.orders} o WHERE NOT o.is_archived ORDER BY o.order_date DESC, o.order_placed_at DESC`);
    for (const order of orders) order.products = await orderLines(order.order_db_id);
    res.json(orders);
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ error: 'Failed to fetch orders' });
  }
});

// Get products for a specific order (used by frontend order detail views)
router.get('/:order_id/products', async (req, res) => {
  const { order_id } = req.params;
  try {
    const order = await findOrder(order_id);
    const products = order ? await orderLines(order.id) : [];
    res.json({ success: true, order_id, products });
  } catch (error) {
    console.error('Error fetching order products:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch order products' });
  }
});

// Create new order (staff Add Order, customer boutique/bundle orders)
router.post('/', async (req, res) => {
  const {
    order_id: providedOrderId, account_name, name, order_date, expected_delivery, status, package_name,
    payment_method, payment_type, shipped_to, shipping_address, remarks, telephone, cellphone, email_address,
    order_quantity, customer_id: providedCustomerId, products, bundle_id, event_date,
    personalized_letter, special_instructions, styling,
  } = req.body;

  if (!account_name || !name || !order_date || !expected_delivery || !status || !package_name) {
    return res.status(400).json({ error: 'Missing required fields for customer order' });
  }
  const byCustomer = req.user?.role === 'customer' || !!req.user?.customer_id;
  if (!byCustomer && !email_address && !cellphone && !providedCustomerId) {
    return res.status(400).json({ error: 'Provide at least an email address or cellphone number for the customer' });
  }
  const boxCount = order_quantity === undefined || order_quantity === null || order_quantity === '' ? 1 : Number(order_quantity);
  if (!Number.isInteger(boxCount) || boxCount < 1) {
    return res.status(400).json({ error: 'Total boxes must be a whole number of at least 1' });
  }
  const startStatus = canonicalStatus(status);
  if (!startStatus) return res.status(400).json({ error: 'Invalid status' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // A signed-in customer orders for themselves; staff pick or add the customer.
    const customerId = byCustomer
      ? req.user.customer_id
      : await findOrAddCustomer(client, {
        customerId: providedCustomerId, name: account_name || name, email: email_address,
        phone: cellphone, telephone, address: shipping_address,
      });

    let items;
    if (bundle_id) {
      const bundle = await client.query('SELECT id FROM bundles WHERE id = $1 AND is_visible AND archived_at IS NULL', [bundle_id]);
      if (!bundle.rows.length) throw fail('Bundle not found or is currently inactive');
      const { rows } = await client.query(
        `SELECT bi.product_id, bi.quantity, p.sku, p.name, p.selling_price, p.cost_price, p.stock_on_hand
         FROM bundle_items bi JOIN products p ON p.id = bi.product_id WHERE bi.bundle_id = $1`, [bundle_id]);
      if (!rows.length) throw fail('This bundle has no items configured yet. Please contact us to place this order.');
      items = rows.map((r) => ({
        productId: r.product_id, sku: r.sku, name: r.name, quantity: r.quantity * boxCount,
        price: Number(r.selling_price) || 0, cost: r.cost_price == null ? null : Number(r.cost_price), stock: Number(r.stock_on_hand),
      }));
      // Early stock check (stock leaves the shelf at To Be Packed).
      for (const p of items) {
        if (p.stock < p.quantity) {
          await client.query('ROLLBACK');
          if (byCustomer) {
            await NotificationService.notifyOverStock({
              customerId: req.user?.customer_id, customerName: req.user?.name, sku: p.sku,
              productName: p.name, requested: p.quantity, inStock: p.stock, context: 'order',
            });
            return res.status(400).json({
              code: 'insufficient_stock',
              error: "We can't fulfil this many sets right now. Our team has been notified and will reach out to help with your order.",
            });
          }
          return res.status(400).json({ error: `Insufficient stock for "${p.name}". Available: ${p.stock}, required: ${p.quantity}` });
        }
      }
    } else {
      items = await resolveItems(Array.isArray(products) ? products : [], client);
    }

    const order = await createOrder(client, {
      orderNumber: providedOrderId,
      customerId,
      bundleId: bundle_id || null,
      source: byCustomer ? (bundle_id ? 'storefront' : 'boutique') : 'staff',
      orderType: package_name,
      status: startStatus,
      boxes: boxCount,
      eventDate: event_date || null,
      expectedDelivery: expected_delivery,
      letter: personalized_letter || null,
      remarks: special_instructions || remarks || null,
      styling: styling || null,
      paymentMethod: payment_method || null,
      paymentType: payment_type || null,
      accountName: account_name,
      staffId: byCustomer ? null : req.user?.user_id,
      items,
      shipTo: { name: shipped_to || name, phone: cellphone || telephone, address: shipping_address },
      note: byCustomer ? 'Order created from customer order process' : 'Order created by staff',
    });
    // An order created straight into a packed status takes its stock now.
    if (hasStockDeducted(order.status)) await deductOrderStock(client, order.id, null, req.user?.user_id);

    await client.query('COMMIT');
    const row = await legacyOrder(order.id);
    const lines = await orderLines(order.id);
    res.status(201).json({
      ...row,
      products: lines.map((l) => ({ line_id: l.line_id, sku: l.sku, quantity: l.quantity, profit_margin: l.profit_margin })),
      original_provided_order_id: providedOrderId && providedOrderId !== order.order_number ? providedOrderId : null,
      build: ORDERS_ROUTE_BUILD,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    sendError(res, error, 'Failed to create customer order.');
  } finally {
    client.release();
  }
});

// Update an order (details, product lines, status)
router.put('/:order_id', blockPacker, async (req, res) => {
  const {
    account_name, name, expected_delivery, status, package_name, payment_method, payment_type,
    shipped_to, shipping_address, remarks, telephone, cellphone, email_address, order_quantity, products,
  } = req.body;

  const boxCount = order_quantity === undefined || order_quantity === null || order_quantity === '' ? undefined : Number(order_quantity);
  if (boxCount !== undefined && (!Number.isInteger(boxCount) || boxCount < 1)) {
    return res.status(400).json({ error: 'Total boxes must be a whole number of at least 1' });
  }
  const hasProductsPayload = Array.isArray(products) && products.length > 0;
  if (hasProductsPayload && products.some((p) => !p.sku || typeof p.quantity !== 'number' || p.quantity <= 0)) {
    return res.status(400).json({ error: 'Each product needs sku and positive quantity' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const order = await findOrder(req.params.order_id, client, { lock: true });
    if (!order) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Order not found' });
    }
    const current = await legacyOrder(order.id, client);
    const target = status !== undefined ? canonicalStatus(status) : order.status;
    if (status !== undefined && !target) throw fail('Invalid status');

    // To Be Packed -> Ready for Delivery needs the delivery details first.
    if (target === 'Ready for Delivery' && order.status !== 'Ready for Delivery') {
      const isPickup = current.delivery_type === 'PICKUP';
      const hasCourier = !!current.courier_name && (!!current.tracking_number || !!current.tracking_link);
      if (!current.delivery_mode_id || (!isPickup && !hasCourier)) {
        throw fail('Delivery tracking info must be filled out (via Delivery Tracking) before this order can move to Ready for Delivery.');
      }
    }

    // New product lines: put back what was taken, swap the lines, take again if still packed.
    if (hasProductsPayload) {
      const wasTaken = hasStockDeducted(order.status);
      if (wasTaken) await restoreOrderStock(client, order.id, null, req.user?.user_id);
      const items = await resolveItems(products, client);
      await client.query('DELETE FROM order_items WHERE order_id = $1', [order.id]);
      await insertItems(client, order.id, items);
      if (wasTaken) await deductOrderStock(client, order.id, null, req.user?.user_id);
    }

    await client.query(
      `UPDATE orders SET
         account_name = COALESCE($2, account_name), order_type = COALESCE($3, order_type),
         payment_method = COALESCE($4, payment_method), payment_type = COALESCE($5, payment_type),
         special_instructions = CASE WHEN $6::boolean THEN $7 ELSE special_instructions END,
         expected_delivery_on = COALESCE($8, expected_delivery_on),
         number_of_boxes = COALESCE($9, number_of_boxes), updated_at = now()
       WHERE id = $1`,
      [order.id, account_name ?? null, package_name ?? null, payment_method ?? null, payment_type ?? null,
        remarks !== undefined, remarks ?? null, expected_delivery || null, boxCount ?? null]);

    if (shipped_to !== undefined || shipping_address !== undefined || cellphone !== undefined) {
      const addr = shipping_address !== undefined ? shipping_address : null;
      if (addr) {
        await saveDelivery(client, order.id, order.customer_id, { name: shipped_to || current.shipped_to, phone: cellphone, address: addr });
      } else {
        await client.query(
          `UPDATE deliveries SET recipient_name = COALESCE($2, recipient_name), recipient_phone = COALESCE($3, recipient_phone), updated_at = now()
           WHERE order_id = $1`, [order.id, shipped_to || null, cellphone || null]);
      }
    }
    // Contact details belong to the customer.
    if (name !== undefined || email_address !== undefined || telephone !== undefined) {
      await client.query(
        `UPDATE customers SET full_name = COALESCE($2, full_name), email = COALESCE($3, email),
                telephone = COALESCE($4, telephone), updated_at = now() WHERE id = $1`,
        [order.customer_id, name || null, email_address || null, telephone || null]);
    }

    let result = { archived: false };
    if (status !== undefined && target !== order.status) {
      result = await changeOrderStatus(client, order, target, { staffId: req.user?.user_id, note: 'Updated from order details' });
    }

    await client.query('COMMIT');
    if (result.archived) return res.json({ archived: true, order_id: order.order_number, status: target });

    const row = await legacyOrder(order.id);
    res.json({ ...row, products: await orderLines(order.id), build: ORDERS_ROUTE_BUILD });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    sendError(res, error, 'Failed to update customer order');
  } finally {
    client.release();
  }
});

// Wedding details: event date, letter, styling and notes are on the order itself now.
router.get('/wedding-orders/:orderId', async (req, res) => {
  try {
    const order = await findOrder(req.params.orderId);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json({
      customer_id: order.customer_id,
      wedding_style: order.styling,
      wedding_date: order.event_date,
      guest_count: order.number_of_boxes,
      color_scheme: null,
      special_requests: order.special_instructions,
      status: order.status,
      created_at: order.created_at,
    });
  } catch (error) {
    console.error('Error fetching wedding order details:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Cancel an order (kept as a record, stock put back if it was taken)
router.delete('/:order_id', blockPacker, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const order = await findOrder(req.params.order_id, client, { lock: true });
    if (!order) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    if (!isCancellable(order.status)) {
      await client.query('ROLLBACK');
      return res.status(403).json({
        success: false,
        message: `Order cannot be cancelled once it is "${order.status}". Cancellation is only possible up to Ready for Delivery.`,
      });
    }
    const block = await checkCancellationGate(order.id, order.status, 'Cancelled', client);
    if (block) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: block });
    }
    const { retainedDeposit } = await changeOrderStatus(client, order, 'Cancelled', { staffId: req.user?.user_id, note: 'Order cancelled' });
    await client.query('COMMIT');
    res.json({
      success: true,
      retained_deposit: retainedDeposit,
      message: retainedDeposit > 0
        ? `Order cancelled. The ₱${retainedDeposit.toLocaleString('en-PH', { minimumFractionDigits: 2 })} down payment is non-refundable and was kept as revenue from a cancelled order.`
        : 'Order cancelled successfully and products restocked.',
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.status && error.status < 500) return res.status(error.status).json({ success: false, message: error.message });
    console.error('Cancel order failed:', error);
    res.status(500).json({ success: false, message: 'Failed to cancel order due to an internal error.', details: error.message });
  } finally {
    client.release();
  }
});

// Gift details list: there is no separate table any more; kept for old callers.
router.get('/gift-details', (req, res) => res.json([]));

// Totals are worked out from the order lines now, so there is nothing to backfill.
router.post('/backfill-total-costs', (req, res) => {
  res.json({ message: 'Order totals are calculated from the order lines; nothing to update.', updatedCount: 0 });
});

// Archived orders (Completed or Cancelled)
router.get('/archived', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM ${L.orders} o WHERE o.status IN ('Completed', 'Cancelled') ORDER BY o.order_date DESC`);
    res.json(rows);
  } catch (error) {
    console.error('Error fetching archived orders:', error);
    res.status(500).json({ message: 'Failed to fetch archived orders' });
  }
});

// One order with its products (mobile order screen). Keep below the other single-segment GETs.
router.get('/:order_id', async (req, res) => {
  try {
    const order = await findOrder(req.params.order_id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const row = await legacyOrder(order.id);
    res.json({
      success: true,
      order: { ...row, archived: row.is_archived, customer_name: row.customer_name || row.name, products: await orderLines(order.id) },
    });
  } catch (error) {
    console.error('Error fetching order:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

module.exports = router;
