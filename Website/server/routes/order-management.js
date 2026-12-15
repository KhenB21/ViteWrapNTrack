const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const verifyJwt = require('../middleware/verifyJwt');
const requireRole = require('../middleware/requireRole');
const L = require('../db/legacy');
const { findOrder, orderLines, changeOrderStatus, VALID_STATUSES } = require('../services/orders');

// Apply authentication middleware to all routes
router.use(verifyJwt());

// GET /api/order-management/orders - Get all orders with enhanced status tracking
router.get('/orders', requireRole(['admin', 'sales_manager', 'assistant_sales', 'packer']), async (req, res) => {
  try {
    const { status, customer_name, date_from, date_to, page = 1, limit = 50 } = req.query;
    
    let whereConditions = [];
    let queryParams = [];
    let paramCount = 0;

    // Build dynamic WHERE clause
    if (status && status !== 'all') {
      paramCount++;
      whereConditions.push(`o.status = $${paramCount}`);
      queryParams.push(status);
    }

    if (customer_name) {
      paramCount++;
      whereConditions.push(`LOWER(o.name) LIKE LOWER($${paramCount})`);
      queryParams.push(`%${customer_name}%`);
    }

    if (date_from) {
      paramCount++;
      whereConditions.push(`o.order_date >= $${paramCount}`);
      queryParams.push(date_from);
    }

    if (date_to) {
      paramCount++;
      whereConditions.push(`o.order_date <= $${paramCount}`);
      queryParams.push(date_to);
    }

    whereConditions.unshift('NOT o.is_archived');
    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;
    const offset = (page - 1) * limit;

    const query = `
      SELECT
        o.order_id, o.name as customer_name, o.shipped_to, o.order_date, o.expected_delivery, o.status,
        o.shipping_address, o.total_cost, o.payment_type, o.payment_method, o.remarks, o.telephone,
        o.cellphone, o.email_address, o.order_placed_at, o.order_paid_at, o.order_shipped_at,
        o.order_received_at, o.status_updated_at, u.username as updated_by_name, o.customer_id
      FROM ${L.orders} o
      LEFT JOIN staff u ON u.id = o.status_updated_by
      ${whereClause}
      ORDER BY o.order_date DESC, o.order_placed_at DESC
      LIMIT $${paramCount + 1} OFFSET $${paramCount + 2}
    `;

    queryParams.push(parseInt(limit), offset);

    const result = await pool.query(query, queryParams);

    // Get total count for pagination
    const countQuery = `
      SELECT COUNT(*) as total
      FROM ${L.orders} o
      ${whereClause}
    `;
    
    const countResult = await pool.query(countQuery, queryParams.slice(0, -2));
    const total = parseInt(countResult.rows[0].total);

    res.json({
      success: true,
      orders: result.rows,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch orders'
    });
  }
});

// PUT /api/order-management/orders/:orderId/status - Update order status
router.put('/orders/:orderId/status', requireRole(['admin', 'super_admin', 'operations_manager', 'sales_manager', 'social_media_manager', 'assistant_sales']), async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status, notes, payment_method } = req.body;
    const updatedBy = req.user.user_id;

    if (!status) {
      return res.status(400).json({
        success: false,
        message: 'Status is required'
      });
    }

    if (!VALID_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    const client = await pool.connect();
    let result;
    let order;
    try {
      await client.query('BEGIN');
      order = await findOrder(orderId, client, { lock: true });
      if (!order) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'Order not found' });
      }
      result = await changeOrderStatus(client, order, status, { staffId: updatedBy, note: notes || null });
      if (payment_method) {
        await client.query('UPDATE orders SET payment_method = $2, payment_type = $3 WHERE id = $1',
          [order.id, payment_method, payment_method === 'Cash' ? 'Cash' : 'Online']);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.status && err.status < 500) return res.status(err.status).json({ success: false, message: err.message });
      throw err;
    } finally {
      client.release();
    }

    if (result.archived) {
      return res.json({ success: true, message: `Order ${status.toLowerCase()} and archived successfully`, archived: true });
    }
    const updated = await pool.query(
      `SELECT o.*, u.username AS updated_by_name FROM ${L.orders} o LEFT JOIN staff u ON u.id = o.status_updated_by WHERE o.order_db_id = $1`,
      [order.id]);
    res.json({ success: true, message: 'Order status updated successfully', order: updated.rows[0] });
  } catch (error) {
    console.error('Error updating order status:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update order status'
    });
  }
});

// GET /api/order-management/orders/:orderId/history - Get order status history
router.get('/orders/:orderId/history', requireRole(['admin', 'sales_manager', 'assistant_sales']), async (req, res) => {
  try {
    const { orderId } = req.params;

    const result = await pool.query(`
      SELECT
        osh.id AS history_id,
        osh.from_status AS old_status,
        osh.to_status AS new_status,
        osh.created_at AS updated_at,
        osh.note AS notes,
        u.username as updated_by_name
      FROM order_status_history osh
      JOIN orders o ON o.id = osh.order_id
      LEFT JOIN staff u ON u.id = osh.staff_id
      WHERE o.order_number = $1 OR o.id::text = $1
      ORDER BY osh.created_at DESC, osh.id DESC
    `, [orderId]);

    res.json({
      success: true,
      history: result.rows
    });
  } catch (error) {
    console.error('Error fetching order history:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch order history'
    });
  }
});

// GET /api/order-management/dashboard-stats - Get dashboard statistics
router.get('/dashboard-stats', requireRole(['admin', 'sales_manager', 'assistant_sales', 'packer']), async (req, res) => {
  try {
    const stats = await pool.query(`
      SELECT
        COUNT(CASE WHEN status = 'Order Placed' THEN 1 END) as order_placed,
        COUNT(CASE WHEN status = 'Order Paid' THEN 1 END) as order_paid,
        COUNT(CASE WHEN status = 'To Be Packed' THEN 1 END) as to_be_packed,
        COUNT(CASE WHEN status = 'Order Shipped Out' THEN 1 END) as order_shipped_out,
        COUNT(CASE WHEN status = 'Ready for Delivery' THEN 1 END) as ready_for_delivery,
        COUNT(CASE WHEN status = 'Order Received' THEN 1 END) as order_received,
        COUNT(CASE WHEN status = 'Completed' THEN 1 END) as completed,
        COUNT(CASE WHEN status = 'Cancelled' THEN 1 END) as cancelled,
        COUNT(*) as total_orders,
        COALESCE(SUM(total_cost), 0) as total_revenue
      FROM ${L.orders} o
      WHERE order_date >= CURRENT_DATE - INTERVAL '30 days'
    `);

    res.json({
      success: true,
      stats: stats.rows[0]
    });
  } catch (error) {
    console.error('Error fetching dashboard stats:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch dashboard statistics'
    });
  }
});

// GET /api/order-management/orders/:orderId - Get single order details
router.get('/orders/:orderId', requireRole(['admin', 'sales_manager', 'assistant_sales', 'packer']), async (req, res) => {
  try {
    const { orderId } = req.params;
    console.log(`Fetching single order details for: ${orderId}`);

    const found = await findOrder(orderId);
    const orderResult = found
      ? await pool.query(`SELECT o.*, u.username AS updated_by_name FROM ${L.orders} o LEFT JOIN staff u ON u.id = o.status_updated_by WHERE o.order_db_id = $1`, [found.id])
      : { rows: [] };
    if (orderResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    const productsResult = { rows: await orderLines(found.id) };

    res.json({
      success: true,
      order: {
        ...orderResult.rows[0],
        products: productsResult.rows
      }
    });
  } catch (error) {
    console.error('Error fetching order details:', error);
    console.error('Error details:', {
      message: error.message,
      code: error.code,
      detail: error.detail,
      hint: error.hint
    });
    res.status(500).json({
      success: false,
      message: 'Failed to fetch order details',
      error: error.message
    });
  }
});

// GET /api/order-management/archived-orders - Get archived orders
router.get('/archived-orders', requireRole(['admin', 'sales_manager', 'assistant_sales']), async (req, res) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const offset = (page - 1) * limit;

    const result = await pool.query(`
      SELECT oh.*, u.username as archived_by_name
      FROM ${L.orders} oh
      LEFT JOIN staff u ON u.id = oh.status_updated_by
      WHERE oh.is_archived
      ORDER BY oh.order_date DESC, oh.archived_at DESC
      LIMIT $1 OFFSET $2
    `, [limit, offset]);

    // Get total count
    const countResult = await pool.query('SELECT COUNT(*) as total FROM orders WHERE archived_at IS NOT NULL');
    const total = parseInt(countResult.rows[0].total);

    res.json({
      success: true,
      orders: result.rows,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Error fetching archived orders:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch archived orders'
    });
  }
});

module.exports = router;
