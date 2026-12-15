// Order list / history routes that used to live in index.js. Archived orders are
// orders with archived_at set (there is no separate order_history table any more).
const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../config/db');
const L = require('../db/legacy');
const verifyJwt = require('../middleware/verifyJwt')();
const requireRole = require('../middleware/requireRole');

const router = express.Router();

// Order fields as before, plus the order's products as JSON.
const ORDER_WITH_PRODUCTS = `
  SELECT o.*,
         o.archived_at,
         COALESCE(a.username, 'System') AS archived_by_name,
         a.avatar_url AS archived_by_avatar_url,
         NULL AS archived_by_profile_picture,
         COALESCE((
           SELECT JSON_AGG(JSON_BUILD_OBJECT(
             'line_id', oi.id, 'sku', p.sku, 'quantity', oi.quantity, 'unit_price', oi.unit_price,
             'profit_estimation', oi.quantity * (oi.unit_price - COALESCE(oi.unit_cost, 0)),
             'profit_margin', CASE WHEN oi.unit_price > 0 THEN ROUND(100 * (oi.unit_price - COALESCE(oi.unit_cost, 0)) / oi.unit_price, 2) ELSE 0 END,
             'name', p.name, 'description', p.description, 'image_url', p.image_url, 'image_data', NULL) ORDER BY oi.id)
           FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.order_id = o.order_db_id
         ), '[]') AS products
  FROM ${L.orders} o
  LEFT JOIN staff a ON a.id = o.staff_id`;

router.get('/orders/customer/:customer_name', async (req, res) => {
  try {
    const { rows } = await pool.query(`${ORDER_WITH_PRODUCTS} WHERE o.name = $1 AND NOT o.is_archived ORDER BY o.order_date DESC`, [req.params.customer_name]);
    res.json(rows);
  } catch (error) {
    console.error('orders by customer:', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/order-history/customer/:customer_name', async (req, res) => {
  try {
    const { rows } = await pool.query(`${ORDER_WITH_PRODUCTS} WHERE o.name = $1 AND o.is_archived ORDER BY o.order_date DESC`, [req.params.customer_name]);
    res.json(rows);
  } catch (error) {
    console.error('order history by customer:', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Signed-in customer's archived orders (mobile app).
router.get('/orders/history', async (req, res) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ message: 'Authentication required' });
  let customerId;
  try { customerId = jwt.verify(token, process.env.JWT_SECRET).customer_id; } catch (_) {
    return res.status(401).json({ message: 'Invalid token' });
  }
  if (!customerId) return res.status(401).json({ message: 'Customer authentication required' });
  try {
    const { rows } = await pool.query(`${ORDER_WITH_PRODUCTS} WHERE o.customer_id = $1 AND o.is_archived ORDER BY o.archived_at DESC`, [customerId]);
    res.json(rows);
  } catch (error) {
    console.error('customer order history:', error.message);
    res.status(500).json({ message: 'Failed to fetch order history' });
  }
});

router.get('/order-history', verifyJwt, requireRole(['admin', 'sales_manager', 'assistant_sales', 'packer']), async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const where = ['o.is_archived'];
    const params = [];
    if (req.query.status && req.query.status !== 'all') { params.push(req.query.status); where.push(`o.status = $${params.length}`); }
    if (req.query.search) { params.push(`%${req.query.search}%`); where.push(`(o.customer_name ILIKE $${params.length} OR o.order_id ILIKE $${params.length})`); }
    const w = `WHERE ${where.join(' AND ')}`;
    const total = (await pool.query(`SELECT COUNT(*)::int AS total FROM ${L.orders} o ${w}`, params)).rows[0].total;
    const { rows } = await pool.query(
      `${ORDER_WITH_PRODUCTS} ${w} ORDER BY o.archived_at DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, params);
    res.json({ success: true, orders: rows, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (error) {
    console.error('order history:', error.message);
    res.status(500).json({ success: false, message: 'Failed to fetch order history' });
  }
});

router.get('/orders/history/:order_id/products', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.sku, oi.quantity, oi.unit_price, p.name, p.description, p.image_url, NULL AS image_data
       FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN products p ON p.id = oi.product_id
       WHERE o.order_number = $1 ORDER BY oi.id`, [req.params.order_id]);
    res.json(rows);
  } catch (error) {
    console.error('archived order products:', error.message);
    res.status(500).json({ message: 'Failed to fetch archived order products' });
  }
});

module.exports = { router, ORDER_WITH_PRODUCTS };
