const express = require('express');
const router = express.Router();
// Central pool
const pool = require('../config/db');
const jwt = require('jsonwebtoken');
const L = require('../db/legacy');
const { saveDefaultAddress, splitAddress } = require('../services/customers');
const requireRole = require('../middleware/requireRole');
// dotenv is loaded once at startup in index.js — no second call needed here.

const STAFF_CUSTOMER_ROLES = [
  'operations_manager',
  'sales_manager',
  'super_admin',
  'admin',
  'business_developer',
  'assistant_sales',
  'social_media_manager',
];

const normalizePhone = (value) => String(value || '').replace(/[^\d+]/g, '');
const isValidEmail = (value) => !value || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const isValidPhilippineMobile = (value) => {
  if (!value) return false;
  const phone = normalizePhone(value);
  return /^09\d{9}$/.test(phone) || /^\+639\d{9}$/.test(phone) || /^639\d{9}$/.test(phone);
};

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
router.use(requireRole(STAFF_CUSTOMER_ROLES));

// Stored as 'Active' / 'Inactive'; the web app uses lower case.
const toStatus = (s) => (String(s || 'active').toLowerCase() === 'inactive' ? 'Inactive' : 'Active');

// Orders per customer (archived ones included), same totals as before.
const ORDER_STATS = `
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS order_count,
           (ARRAY_AGG(o.status ORDER BY o.order_date DESC NULLS LAST))[1] AS latest_order_status,
           MAX(o.order_date) AS latest_order_date,
           COALESCE(SUM(o.total_cost), 0) AS total_spent
    FROM ${L.orders} o WHERE o.customer_id = cd.customer_id
  ) stats ON true`;

const customerById = (id) => pool.query(`SELECT cd.* FROM ${L.customerDetails} cd WHERE cd.customer_id = $1`, [id]);

router.get('/', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT cd.*, COALESCE(stats.order_count, 0) AS order_count, stats.latest_order_status,
             stats.latest_order_date, COALESCE(stats.total_spent, 0) AS total_spent
      FROM ${L.customerDetails} cd ${ORDER_STATS}
      WHERE cd.archived_at IS NULL
      ORDER BY cd.customer_id DESC`);
    res.json(result.rows);
  } catch (err) {
    console.error('List customers:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

async function findDuplicate(email, mobile, exceptId = 0) {
  const { rows } = await pool.query(`
    SELECT id FROM customers
    WHERE id <> $3 AND (lower(email) = lower($1)
       OR regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = regexp_replace($2, '[^0-9]', '', 'g'))
    LIMIT 1`, [email, mobile, exceptId]);
  return rows.length > 0;
}

function validate(body) {
  const { name, cellphone, phone_number, email_address, address } = body;
  const mobile = cellphone || phone_number;
  if (!name || !email_address || !mobile || !address) return 'Full name, email, cellphone, and shipping address are required';
  if (!isValidEmail(email_address)) return 'Invalid email address';
  if (!isValidPhilippineMobile(mobile)) return 'Cellphone must use Philippine format (+63 or 09)';
  return null;
}

router.post('/', async (req, res) => {
  const problem = validate(req.body);
  if (problem) return res.status(400).json({ error: problem });
  const { name, telephone, cellphone, phone_number, email_address, address, status } = req.body;
  const mobile = cellphone || phone_number;
  const client = await pool.connect();
  try {
    if (await findDuplicate(email_address, mobile)) {
      return res.status(400).json({ error: 'A customer with the same email or cellphone already exists' });
    }
    await client.query('BEGIN');
    // Added by staff: no online login (they can sign up later with the same email).
    const made = await client.query(
      `INSERT INTO customers (full_name, email, phone, telephone, status) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [name, email_address, mobile, telephone || null, toStatus(status)]);
    await saveDefaultAddress(made.rows[0].id, splitAddress(address), client);
    await client.query('COMMIT');
    res.status(201).json((await customerById(made.rows[0].id)).rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return res.status(400).json({ error: 'Email already exists' });
    console.error('Create customer:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

router.put('/:id', async (req, res) => {
  const problem = validate(req.body);
  if (problem) return res.status(400).json({ error: problem });
  const { id } = req.params;
  const { name, telephone, cellphone, phone_number, email_address, address, status } = req.body;
  const mobile = cellphone || phone_number;
  const client = await pool.connect();
  try {
    if (await findDuplicate(email_address, mobile, id)) {
      return res.status(400).json({ error: 'A customer with the same email or cellphone already exists' });
    }
    const current = await client.query('SELECT auth_user_id, email FROM customers WHERE id = $1', [id]);
    if (!current.rows.length) return res.status(404).json({ error: 'Customer not found' });
    await client.query('BEGIN');
    await client.query(
      `UPDATE customers SET full_name = $1, phone = $2, telephone = $3, email = $4, status = $5 WHERE id = $6`,
      [name, mobile, telephone || null, email_address, toStatus(status), id]);
    // Replace the address parts with the new one-line address.
    await client.query('DELETE FROM customer_addresses WHERE customer_id = $1 AND is_default', [id]);
    await saveDefaultAddress(id, splitAddress(address), client);
    if (current.rows[0].auth_user_id && current.rows[0].email.toLowerCase() !== email_address.toLowerCase()) {
      await require('../services/supabaseAuth').setEmail(current.rows[0].auth_user_id, email_address);
    }
    await client.query('COMMIT');
    res.json((await customerById(id)).rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return res.status(400).json({ error: 'Email already exists' });
    console.error('Update customer:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// "Delete" only deactivates, as before.
router.delete('/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(`UPDATE customers SET status = 'Inactive' WHERE id = $1 RETURNING id`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Customer not found' });
    res.json({ message: 'Customer deactivated successfully', customer: (await customerById(req.params.id)).rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/email/:email', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT cd.customer_id, cd.name, cd.email_address, cd.phone_number, cd.telephone, cd.cellphone, cd.address,
              NULL AS company, NULL AS notes, cd.status
       FROM ${L.customerDetails} cd WHERE lower(cd.email_address) = lower($1)`, [req.params.email]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Customer not found' });
    res.json({ success: true, ...rows[0] });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch customer details' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const { rows } = await customerById(req.params.id);
    if (!rows.length) return res.status(404).json({ error: 'Customer not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:id/orders', async (req, res) => {
  try {
    const exists = await pool.query('SELECT 1 FROM customers WHERE id = $1', [req.params.id]);
    if (!exists.rows.length) return res.status(404).json({ error: 'Customer not found' });
    const { rows } = await pool.query(
      `SELECT o.order_id, o.order_date, o.expected_delivery, o.status, o.total_cost, o.shipping_address, o.is_archived
       FROM ${L.orders} o WHERE o.customer_id = $1 ORDER BY o.order_date DESC NULLS LAST`, [req.params.id]);
    res.json({
      success: true,
      ongoing: rows.filter((o) => !o.is_archived),
      history: rows.filter((o) => o.is_archived),
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
