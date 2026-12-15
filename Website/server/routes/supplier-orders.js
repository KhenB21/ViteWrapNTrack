// Orders placed with suppliers (mounted at /api/supplier-orders).
// A received order stays in supplier_orders with status 'Received' — that is its history.
const express = require('express');
const pool = require('../config/db');
const verifyJwt = require('../middleware/verifyJwt');
const requireRole = require('../middleware/requireRole');
const { toStaffId } = require('../services/stock');

const router = express.Router();
const STAFF_SUPPLIER_ORDER_ROLES = ['operations_manager', 'sales_manager', 'super_admin', 'admin'];
const SUPPLIER_ORDER_STATUSES = ['Waiting', 'Pending', 'Ordered', 'In Transit', 'Received', 'Cancelled'];

router.use(verifyJwt());
router.use(requireRole(STAFF_SUPPLIER_ORDER_ROLES));

// Old field names: supplier_order_id is the order code (e.g. SO1712345678901).
const ORDER_SQL = `
  SELECT so.code AS supplier_order_id, so.id AS supplier_order_db_id, so.supplier_id, so.status,
         so.ordered_on AS order_date, so.expected_on AS expected_delivery, so.remarks,
         so.received_at AS received_date, s.company_name AS supplier_name, so.created_at, so.updated_at
  FROM supplier_orders so JOIN suppliers s ON s.id = so.supplier_id`;
const ITEMS_SQL = `
  SELECT so.code AS supplier_order_id, p.sku AS product_id, soi.variation, soi.quantity, soi.unit_cost,
         p.name AS product_name, p.description, p.image_url, NULL AS image_data
  FROM supplier_order_items soi
  JOIN supplier_orders so ON so.id = soi.supplier_order_id
  JOIN products p ON p.id = soi.product_id
  WHERE so.code = $1 ORDER BY soi.id`;

const listOrders = (where, params = []) => pool.query(`${ORDER_SQL} WHERE so.archived_at IS NULL AND ${where} ORDER BY so.ordered_on DESC, so.id DESC`, params);

router.get('/', async (req, res) => {
  try {
    res.json((await listOrders(`so.status <> 'Received'`)).rows);
  } catch (error) {
    console.error('Supplier orders:', error.message);
    res.status(500).json({ message: 'Error fetching supplier orders' });
  }
});

router.get('/supplier/:supplierId', async (req, res) => {
  try {
    res.json((await listOrders(`so.status <> 'Received' AND so.supplier_id = $1`, [req.params.supplierId])).rows);
  } catch (error) {
    console.error('Supplier orders:', error.message);
    res.status(500).json({ message: 'Error fetching supplier orders' });
  }
});

async function replaceItems(client, orderDbId, items = []) {
  await client.query('DELETE FROM supplier_order_items WHERE supplier_order_id = $1', [orderDbId]);
  for (const item of items) {
    const qty = Number(item.quantity);
    if (!item.product_id || !Number.isInteger(qty) || qty <= 0) continue;
    const product = await client.query('SELECT id, cost_price FROM products WHERE sku = $1', [item.product_id]);
    if (!product.rows.length) {
      const err = new Error(`Product ${item.product_id} not found`);
      err.status = 400;
      throw err;
    }
    await client.query(
      `INSERT INTO supplier_order_items (supplier_order_id, product_id, variation, quantity, unit_cost)
       VALUES ($1, $2, $3, $4, $5)`,
      [orderDbId, product.rows[0].id, item.variation || null, qty, item.unit_cost ?? product.rows[0].cost_price]);
  }
}

async function orderWithItems(client, code) {
  const order = (await client.query(`${ORDER_SQL} WHERE so.code = $1`, [code])).rows[0];
  if (!order) return null;
  return { ...order, items: (await client.query(ITEMS_SQL, [code])).rows };
}

router.post('/', async (req, res) => {
  const { supplier_id, status, order_date, expected_delivery, remarks, items } = req.body;
  if (!SUPPLIER_ORDER_STATUSES.includes(status)) return res.status(400).json({ message: 'Invalid supplier delivery status' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const code = `SO${Date.now()}`;
    const made = await client.query(
      `INSERT INTO supplier_orders (code, supplier_id, status, ordered_on, expected_on, remarks, staff_id, received_at)
       VALUES ($1, $2, $3, COALESCE($4::date, current_date), $5, $6, $7, CASE WHEN $3 = 'Received' THEN now() END) RETURNING id`,
      [code, supplier_id, status, order_date || null, expected_delivery || null, remarks || null, toStaffId(req.user?.user_id)]);
    await replaceItems(client, made.rows[0].id, items);
    await client.query('COMMIT');
    res.status(201).json(await orderWithItems(pool, code));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Create supplier order:', error.message);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Error creating order' });
  } finally {
    client.release();
  }
});

router.put('/:orderId', async (req, res) => {
  const { status, expected_delivery, remarks, items } = req.body;
  if (!SUPPLIER_ORDER_STATUSES.includes(status)) return res.status(400).json({ message: 'Invalid supplier delivery status' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE supplier_orders SET status = $1, expected_on = $2, remarks = $3,
              received_at = CASE WHEN $1 = 'Received' THEN COALESCE(received_at, now()) ELSE NULL END
       WHERE code = $4 RETURNING id`,
      [status, expected_delivery || null, remarks || null, req.params.orderId]);
    if (!updated.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Supplier order not found' });
    }
    // Items are kept as they are once the order is received (that is its history).
    if (status !== 'Received' && Array.isArray(items)) await replaceItems(client, updated.rows[0].id, items);
    await client.query('COMMIT');
    res.json(await orderWithItems(pool, req.params.orderId));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Update supplier order:', error.message);
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Error updating supplier order' });
  } finally {
    client.release();
  }
});

router.delete('/:orderId', async (req, res) => {
  try {
    await pool.query('DELETE FROM supplier_orders WHERE code = $1', [req.params.orderId]);
    res.json({ message: 'Order deleted successfully' });
  } catch (error) {
    if (error.code === '23503') {
      // Stock was already recorded against it: keep it, just hide it.
      await pool.query('UPDATE supplier_orders SET archived_at = now() WHERE code = $1', [req.params.orderId]).catch(() => {});
      return res.json({ message: 'Order deleted successfully' });
    }
    console.error('Delete supplier order:', error.message);
    res.status(500).json({ message: 'Error deleting supplier order' });
  }
});

router.get('/history/supplier/:supplierId', async (req, res) => {
  try {
    res.json((await listOrders(`so.status = 'Received' AND so.supplier_id = $1`, [req.params.supplierId])).rows);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching supplier order history' });
  }
});

router.get('/history/:orderId/items', async (req, res) => {
  try {
    res.json((await pool.query(ITEMS_SQL, [req.params.orderId])).rows);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching supplier order history items' });
  }
});

router.get('/:orderId/items', async (req, res) => {
  try {
    res.json((await pool.query(ITEMS_SQL, [req.params.orderId])).rows);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching supplier order items' });
  }
});

module.exports = router;
