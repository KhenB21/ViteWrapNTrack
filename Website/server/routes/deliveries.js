const express = require('express');
const multer = require('multer');
const pool = require('../config/db');
const verifyJwt = require('../middleware/verifyJwt');
const requireRole = require('../middleware/requireRole');
const {
  DELIVERY_STATUSES,
  TRACKING_UNAVAILABLE_MESSAGE,
} = require('../services/deliveryService');
const NotificationService = require('../services/notificationService');
const { uploadImage } = require('../services/images');
const { findOrder } = require('../services/orders');
const L = require('../db/legacy');

const router = express.Router();

const STAFF_DELIVERY_ROLES = ['operations_manager', 'sales_manager', 'social_media_manager', 'super_admin', 'admin'];

// Proof photos go to Cloudinary (wrapntrack/delivery-proofs); only the link is saved.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error('Proof must be a JPG, PNG, or WEBP image'));
    }
    cb(null, true);
  },
});

const isValidUrl = (value) => {
  if (!value) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol);
  } catch (_error) {
    return false;
  }
};
const toStaffId = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

// Delivery rows in the old field names (one per order, live or archived).
const DELIVERY_SQL = `
  SELECT o.order_id, o.order_db_id, o.customer_id, o.name AS customer_name, o.shipped_to, o.shipping_address,
         o.cellphone, o.telephone, o.email_address, o.order_date, o.expected_delivery,
         o.status AS order_status, o.total_cost, COALESCE(o.order_quantity, 0) AS total_boxes,
         COALESCE(o.delivery_status, 'Pending') AS delivery_status, o.delivery_method, o.delivery_mode_id,
         o.delivery_type, o.courier_name, o.tracking_number, o.tracking_link,
         (o.tracking_link IS NOT NULL) AS tracking_link_available,
         CASE WHEN o.tracking_link IS NULL AND COALESCE(o.delivery_type, '') <> 'PICKUP' THEN $MSG::text END AS tracking_unavailable_message,
         o.proof_image_url,
         (SELECT MAX(e.created_at) FROM delivery_events e JOIN deliveries d ON d.id = e.delivery_id
           WHERE d.order_id = o.order_db_id AND e.proof_url IS NOT NULL) AS proof_uploaded_at,
         o.sent_at, o.picked_up_at, o.delivered_at, o.delivery_remarks, o.delivery_updated_at,
         (SELECT s.username FROM delivery_events e JOIN deliveries d ON d.id = e.delivery_id
            LEFT JOIN staff s ON s.id = e.staff_id
           WHERE d.order_id = o.order_db_id ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS delivery_updated_by_name,
         o.is_archived AS archived
  FROM ${L.orders} o`;
const withMsg = (sql, n) => sql.split('$MSG').join(`$${n}`);

router.use(verifyJwt());
router.use(requireRole(STAFF_DELIVERY_ROLES));

router.get('/modes', async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, name, type, true AS is_active, requires_tracking_number, allows_tracking_link, allows_proof_upload
      FROM delivery_modes
      ORDER BY CASE type WHEN 'COURIER' THEN 1 WHEN 'SAME_DAY' THEN 2 WHEN 'PICKUP' THEN 3 ELSE 4 END, name
    `);
    res.json({ success: true, modes: result.rows });
  } catch (error) {
    console.error('Error fetching delivery modes:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch delivery modes' });
  }
});

router.get('/', async (req, res) => {
  try {
    const { status, search, expected_date, delivery_mode, courier } = req.query;
    // Every order except cancelled ones, from freshly placed through completed.
    const clauses = [`d.order_status <> 'Cancelled'`];
    const params = [];
    let index = 1;
    if (status && status !== 'all') { clauses.push(`d.delivery_status = $${index++}`); params.push(status); }
    if (delivery_mode && delivery_mode !== 'all') { clauses.push(`COALESCE(d.delivery_method, '') = $${index++}`); params.push(delivery_mode); }
    if (courier) { clauses.push(`COALESCE(d.courier_name, '') ILIKE $${index++}`); params.push(`%${courier}%`); }
    if (expected_date) { clauses.push(`d.expected_delivery = $${index++}`); params.push(expected_date); }
    if (search) {
      clauses.push(`(d.order_id ILIKE $${index} OR d.customer_name ILIKE $${index} OR d.shipped_to ILIKE $${index}
        OR d.shipping_address ILIKE $${index} OR COALESCE(d.tracking_number, '') ILIKE $${index}
        OR COALESCE(d.courier_name, '') ILIKE $${index})`);
      params.push(`%${search}%`);
      index++;
    }
    const result = await pool.query(`
      SELECT * FROM (${withMsg(DELIVERY_SQL, index)}) d
      WHERE ${clauses.join(' AND ')}
      ORDER BY d.expected_delivery ASC NULLS LAST, d.order_date DESC NULLS LAST
      LIMIT 300
    `, [...params, TRACKING_UNAVAILABLE_MESSAGE]);
    res.json({ success: true, deliveries: result.rows });
  } catch (error) {
    console.error('Error fetching deliveries:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch deliveries' });
  }
});

router.get('/:orderId', async (req, res) => {
  try {
    const order = await findOrder(req.params.orderId);
    if (!order) return res.status(404).json({ success: false, message: 'Delivery order not found' });
    const { rows } = await pool.query(`
      SELECT d.*, o2.*, d.order_status, d.total_boxes, d.tracking_unavailable_message, d.archived,
             COALESCE((SELECT json_agg(json_build_object('sku', p.sku, 'name', p.name, 'quantity', oi.quantity, 'unit_price', oi.unit_price) ORDER BY oi.id)
                       FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.order_id = d.order_db_id), '[]'::json) AS products
      FROM (${withMsg(DELIVERY_SQL, 2)}) d
      JOIN ${L.orders} o2 ON o2.order_db_id = d.order_db_id
      WHERE d.order_db_id = $1`, [order.id, TRACKING_UNAVAILABLE_MESSAGE]);
    res.json({ success: true, delivery: rows[0] });
  } catch (error) {
    console.error('Error fetching delivery:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch delivery' });
  }
});

router.get('/:orderId/history', async (req, res) => {
  try {
    const order = await findOrder(req.params.orderId);
    if (!order) return res.json({ success: true, history: [] });
    const result = await pool.query(`
      SELECT e.id, o.order_number AS order_id, e.status, e.remarks, dm.name AS delivery_method, d.delivery_mode_id,
             dm.type AS delivery_type, d.courier_name, d.tracking_number, d.tracking_url AS tracking_link,
             e.proof_url AS proof_image_url, e.staff_id AS updated_by, s.username AS updated_by_name, e.created_at
      FROM delivery_events e
      JOIN deliveries d ON d.id = e.delivery_id
      JOIN orders o ON o.id = d.order_id
      LEFT JOIN delivery_modes dm ON dm.id = d.delivery_mode_id
      LEFT JOIN staff s ON s.id = e.staff_id
      WHERE d.order_id = $1
      ORDER BY e.created_at DESC, e.id DESC
    `, [order.id]);
    res.json({ success: true, history: result.rows });
  } catch (error) {
    console.error('Error fetching delivery history:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch delivery history' });
  }
});

async function deliveryRow(orderDbId, db = pool) {
  const { rows } = await db.query(`SELECT * FROM (${withMsg(DELIVERY_SQL, 2)}) d WHERE d.order_db_id = $1`, [orderDbId, TRACKING_UNAVAILABLE_MESSAGE]);
  return rows[0];
}

router.patch('/:orderId', async (req, res) => {
  const {
    delivery_status, delivery_mode_id, delivery_method, delivery_type, courier_name,
    tracking_number, tracking_link_available, tracking_link, delivery_remarks,
  } = req.body || {};

  if (!DELIVERY_STATUSES.includes(delivery_status)) {
    return res.status(400).json({ success: false, message: 'Invalid delivery status' });
  }
  if (!delivery_mode_id && !delivery_method) {
    return res.status(400).json({ success: false, message: 'Delivery mode is required' });
  }

  const modeResult = delivery_mode_id
    ? await pool.query('SELECT * FROM delivery_modes WHERE id = $1', [delivery_mode_id])
    : await pool.query("SELECT * FROM delivery_modes WHERE name = $1 OR (name = 'Other / Manual' AND NOT EXISTS (SELECT 1 FROM delivery_modes WHERE name = $1)) ORDER BY (name = $1) DESC LIMIT 1", [delivery_method]);
  if (!modeResult.rows.length) return res.status(400).json({ success: false, message: 'Invalid delivery mode' });
  const mode = modeResult.rows[0];

  const isPickup = mode.type === 'PICKUP';
  const linkAvailable = !isPickup && (tracking_link_available === true || tracking_link_available === 'true');
  if (linkAvailable && !isValidUrl(tracking_link)) {
    return res.status(400).json({ success: false, message: 'A valid tracking URL is required when tracking link is available' });
  }
  const finalTrackingNumber = isPickup ? null : (tracking_number || null);
  const finalTrackingLink = linkAvailable ? tracking_link : null;
  const finalCourierName = isPickup ? null : (courier_name || mode.name || null);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const order = await findOrder(req.params.orderId, client);
    if (!order) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Delivery order not found' });
    }
    const { rows } = await client.query(`
      UPDATE deliveries
      SET status = $2, delivery_mode_id = $3, courier_name = $4, tracking_number = $5, tracking_url = $6,
          delivered_at = CASE WHEN $2 IN ('Delivered', 'Picked Up') THEN COALESCE(delivered_at, now()) ELSE delivered_at END,
          updated_at = now()
      WHERE order_id = $1 RETURNING id`,
    [order.id, delivery_status, mode.id, finalCourierName, finalTrackingNumber, finalTrackingLink]);
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Delivery order not found' });
    }
    await client.query(
      `INSERT INTO delivery_events (delivery_id, status, remarks, staff_id) VALUES ($1, $2, $3, (SELECT id FROM staff WHERE id = $4))`,
      [rows[0].id, delivery_status, delivery_remarks || null, toStaffId(req.user?.user_id)]);
    await client.query('COMMIT');

    const delivery = await deliveryRow(order.id);
    if (linkAvailable && finalTrackingLink && delivery.customer_id) {
      try {
        await NotificationService.createNotification({
          userId: delivery.customer_id,
          title: 'Tracking Link Available',
          message: `A tracking link is now available for order ${order.order_number}.`,
          type: 'delivery_tracking',
          priority: 'normal',
          category: 'delivery',
          metadata: { order_id: order.order_number, tracking_link: finalTrackingLink },
          audience: 'customer',
        });
      } catch (notifyError) {
        console.error('Error creating tracking link notification:', notifyError);
      }
    }
    res.json({ success: true, delivery });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error updating delivery:', error);
    res.status(500).json({ success: false, message: 'Failed to update delivery' });
  } finally {
    client.release();
  }
});

router.post('/:orderId/proof', (req, res) => {
  upload.single('proof')(req, res, async (uploadError) => {
    if (uploadError) return res.status(400).json({ success: false, message: uploadError.message || 'Invalid proof image' });
    if (!req.file) return res.status(400).json({ success: false, message: 'Proof image is required' });
    try {
      const order = await findOrder(req.params.orderId);
      if (!order) return res.status(404).json({ success: false, message: 'Delivery order not found' });
      const d = await pool.query('SELECT id, status FROM deliveries WHERE order_id = $1', [order.id]);
      if (!d.rows.length) return res.status(404).json({ success: false, message: 'Delivery order not found' });
      const saved = await uploadImage(req.file.buffer, 'delivery-proofs');
      await pool.query(
        `INSERT INTO delivery_events (delivery_id, status, remarks, proof_url, proof_public_id, staff_id)
         VALUES ($1, $2, 'Proof of sending uploaded', $3, $4, (SELECT id FROM staff WHERE id = $5))`,
        [d.rows[0].id, d.rows[0].status, saved.url, saved.public_id, toStaffId(req.user?.user_id)]);
      await pool.query('UPDATE deliveries SET updated_at = now() WHERE id = $1', [d.rows[0].id]);
      res.json({ success: true, proof_image_url: saved.url, delivery: await deliveryRow(order.id) });
    } catch (error) {
      console.error('Error uploading proof:', error);
      res.status(500).json({ success: false, message: 'Failed to upload proof image' });
    }
  });
});

module.exports = router;
