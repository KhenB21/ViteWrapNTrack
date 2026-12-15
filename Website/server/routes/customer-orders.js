const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const verifyJwt = require('../middleware/verifyJwt');
const { TRACKING_UNAVAILABLE_MESSAGE } = require('../services/deliveryService');
const L = require('../db/legacy');
const { findOrder, orderLines, addHistory } = require('../services/orders');

// A live order can be confirmed as received once it is out for (or marked) delivered.
const RECEIPT_CONFIRMABLE_DELIVERY_STATUSES = ['Sent / Shipped', 'Delivered'];
const CUSTOMER_RECEIPT_NOTE = 'Marked received by customer';

// Whether the customer can still tap "Order Received": a live order that has shipped,
// or an order staff completed (archived) that the customer has not confirmed yet.
const canConfirmReceipt = (order) => (
  order.archived
    ? order.status === 'Completed' && !order.receipt_confirmed
    : RECEIPT_CONFIRMABLE_DELIVERY_STATUSES.includes(order.delivery_status)
);

// Apply authentication middleware to all routes
router.use(verifyJwt());

// Orders in the customer-page shape. Live and archived orders come from the same table now;
// receipt_confirmed means the customer tapped "Order Received" (orders.received_at).
const CUSTOMER_ORDER_SQL = `
  SELECT o.order_id, o.order_db_id, o.name AS customer_name, o.shipped_to, o.order_date, o.expected_delivery,
         o.status, o.shipping_address, o.total_cost, o.number_of_boxes AS total_boxes,
         o.remaining_balance, o.total_verified_payments,
         CASE WHEN o.payment_status = 'Pending' THEN 'Partially Paid' ELSE o.payment_status END AS payment_status,
         o.payment_type, o.payment_method, o.account_name, o.remarks, o.telephone, o.cellphone, o.email_address,
         o.order_placed_at, o.order_paid_at, o.order_shipped_at, o.order_received_at, o.status_updated_at,
         o.customer_id, o.bundle_id, o.order_type AS package_name, o.event_date, o.personalized_letter, o.styling,
         COALESCE(o.delivery_status, 'Pending') AS delivery_status, o.delivery_method, o.delivery_mode_id, o.delivery_type,
         o.courier_name, o.tracking_number, o.tracking_link_available, o.tracking_link,
         CASE WHEN o.tracking_link IS NULL THEN $T::text END AS tracking_unavailable_message,
         o.proof_image_url, NULL::timestamptz AS proof_uploaded_at, o.delivery_remarks, o.sent_at, o.picked_up_at, o.delivered_at,
         o.is_archived AS archived, o.archived_at,
         (o.order_received_at IS NOT NULL) AS receipt_confirmed,
         CASE WHEN o.is_archived THEN o.status = 'Completed' AND o.order_received_at IS NULL
              ELSE COALESCE(o.delivery_status, 'Pending') IN ('Sent / Shipped', 'Delivered') END AS can_confirm_receipt,
         COALESCE((
           SELECT json_agg(json_build_object(
                    'sku', p.sku, 'name', p.name, 'quantity', oi.quantity, 'unit_price', oi.unit_price,
                    'image_url', p.image_url, 'has_image', p.image_url IS NOT NULL, 'image_version', p.updated_at)
                  ORDER BY oi.id)
           FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.order_id = o.order_db_id
         ), '[]'::json) AS products
  FROM ${L.orders} o`;

const withMessage = (sql) => sql.split('$T').join('$1');

function sortAndPage(req, res, allOrders) {
  if (req.query.status) {
    const statuses = String(req.query.status).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (statuses.length) allOrders = allOrders.filter((o) => statuses.includes(String(o.status).toLowerCase()));
  }
  allOrders.sort((a, b) => {
    const d = new Date(b.order_date) - new Date(a.order_date);
    if (d) return d;
    return new Date(b.status_updated_at || b.order_date) - new Date(a.status_updated_at || a.order_date);
  });
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const total = allOrders.length;
  res.json({
    success: true,
    orders: allOrders.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  });
}

// GET /api/customer-orders/orders - the signed-in customer's orders (staff: all, or ?customer_id=)
router.get('/orders', async (req, res) => {
  try {
    let customerId = req.user.customer_id;
    if (!customerId && req.user.user_id) {
      if (!req.query.customer_id) return await getAllOrdersForEmployee(req, res);
      customerId = req.query.customer_id;
    }
    if (!customerId) {
      return res.status(401).json({
        success: false,
        message: 'Customer authentication required or customer_id parameter needed for employee access',
      });
    }
    const { rows } = await pool.query(`${withMessage(CUSTOMER_ORDER_SQL)} WHERE o.customer_id = $2`, [TRACKING_UNAVAILABLE_MESSAGE, customerId]);
    sortAndPage(req, res, rows);
  } catch (error) {
    console.error('Error fetching customer orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

// The order if this user may see it (customers: only their own).
async function visibleOrder(req, orderRef) {
  const customerId = req.user.customer_id;
  if (!customerId && !req.user.user_id) return { error: 401 };
  const order = await findOrder(orderRef);
  if (!order || (customerId && Number(order.customer_id) !== Number(customerId))) return { error: 404 };
  return { order };
}

// GET /api/customer-orders/orders/:orderId - one order with products, status and delivery history
router.get('/orders/:orderId', async (req, res) => {
  try {
    const { order: found, error } = await visibleOrder(req, req.params.orderId);
    if (error === 401) return res.status(401).json({ success: false, message: 'Customer authentication required' });
    if (error) return res.status(404).json({ success: false, message: 'Order not found' });

    const { rows } = await pool.query(
      `SELECT o.*, COALESCE(o.delivery_status, 'Pending') AS delivery_status, u.username AS updated_by_name,
              (o.order_received_at IS NOT NULL) AS receipt_confirmed
       FROM ${L.orders} o LEFT JOIN staff u ON u.id = o.status_updated_by WHERE o.order_db_id = $1`, [found.id]);
    const order = rows[0];
    const products = await orderLines(found.id);
    const history = await pool.query(
      `SELECT h.from_status AS old_status, h.to_status AS new_status, h.created_at AS updated_at, h.note AS notes,
              u.username AS updated_by_name
       FROM order_status_history h LEFT JOIN staff u ON u.id = h.staff_id
       WHERE h.order_id = $1 ORDER BY h.created_at, h.id`, [found.id]);
    const deliveryHistory = await pool.query(
      `SELECT e.status, e.remarks, dm.name AS delivery_method, d.courier_name, d.tracking_number,
              d.tracking_url AS tracking_link, e.proof_url AS proof_image_url, e.created_at
       FROM delivery_events e JOIN deliveries d ON d.id = e.delivery_id
       LEFT JOIN delivery_modes dm ON dm.id = d.delivery_mode_id
       WHERE d.order_id = $1 ORDER BY e.created_at, e.id`, [found.id]);

    const receiptConfirmed = Boolean(order.receipt_confirmed);
    const trackingMessage = order.tracking_link ? null : TRACKING_UNAVAILABLE_MESSAGE;
    res.json({
      success: true,
      order: {
        ...order,
        archived: order.is_archived,
        tracking_unavailable_message: trackingMessage,
        receipt_confirmed: receiptConfirmed,
        can_confirm_receipt: canConfirmReceipt({ ...order, archived: order.is_archived, receipt_confirmed: receiptConfirmed }),
        products,
        statusHistory: history.rows,
        deliveryHistory: deliveryHistory.rows,
        delivery: {
          delivery_status: order.delivery_status || 'Pending',
          delivery_method: order.delivery_method,
          delivery_type: order.delivery_type,
          courier_name: order.courier_name,
          tracking_number: order.tracking_number,
          tracking_link_available: order.tracking_link_available,
          tracking_link: order.tracking_link,
          tracking_unavailable_message: trackingMessage || TRACKING_UNAVAILABLE_MESSAGE,
          proof_image_url: order.proof_image_url,
          proof_uploaded_at: null,
          sent_at: order.sent_at,
          picked_up_at: order.picked_up_at,
          delivered_at: order.delivered_at,
          delivery_remarks: order.delivery_remarks,
        },
        trackingStage: getCustomerTrackingStage(order.status, receiptConfirmed),
      },
    });
  } catch (error) {
    console.error('Error fetching order details:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch order details' });
  }
});

// GET /api/customer-orders/tracking/:orderId - tracking steps
router.get('/tracking/:orderId', async (req, res) => {
  try {
    const { order: found, error } = await visibleOrder(req, req.params.orderId);
    if (error === 401) return res.status(401).json({ success: false, message: 'Customer authentication required' });
    if (error) return res.status(404).json({ success: false, message: 'Order not found' });
    const { rows } = await pool.query(
      `SELECT o.order_id, o.status, COALESCE(o.delivery_status, 'Pending') AS delivery_status, o.order_placed_at,
              o.order_paid_at, o.order_shipped_at, o.order_received_at, o.expected_delivery, o.shipping_address,
              o.total_cost, o.is_archived AS archived, (o.order_received_at IS NOT NULL) AS receipt_confirmed
       FROM ${L.orders} o WHERE o.order_db_id = $1`, [found.id]);
    const order = rows[0];
    const trackingStage = getCustomerTrackingStage(order.status, order.receipt_confirmed);
    res.json({
      success: true,
      tracking: {
        orderId: order.order_id,
        currentStage: trackingStage,
        deliveryStatus: order.delivery_status,
        receiptConfirmed: Boolean(order.receipt_confirmed),
        canConfirmReceipt: canConfirmReceipt(order),
        steps: getTrackingSteps(order, trackingStage),
        expectedDelivery: order.expected_delivery,
        shippingAddress: order.shipping_address,
        totalCost: order.total_cost,
      },
    });
  } catch (error) {
    console.error('Error fetching order tracking:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch order tracking' });
  }
});

// PATCH /api/customer-orders/orders/:orderId/receive - the customer confirms the order arrived.
// A shipped order becomes Completed; an order staff already completed just records the confirmation.
router.patch('/orders/:orderId/receive', async (req, res) => {
  const customerId = req.user.customer_id;
  if (!customerId) {
    return res.status(403).json({ success: false, message: 'Only customers can confirm receipt of an order' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const order = await findOrder(req.params.orderId, client, { lock: true });
    if (!order || Number(order.customer_id) !== Number(customerId)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    const d = await client.query('SELECT id, status FROM deliveries WHERE order_id = $1', [order.id]);
    const delivery = d.rows[0];

    if (order.archived_at) {
      if (order.status !== 'Completed') {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: `This order is already ${String(order.status).toLowerCase()} — there's nothing left to confirm.`,
        });
      }
      if (order.received_at) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'You have already confirmed receiving this order.' });
      }
    } else if (!delivery || !RECEIPT_CONFIRMABLE_DELIVERY_STATUSES.includes(delivery.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'This order is not yet out for delivery, so it cannot be marked as received.',
      });
    }

    await client.query(
      `UPDATE orders SET status = 'Completed', received_at = now(), archived_at = COALESCE(archived_at, now()), updated_at = now()
       WHERE id = $1`, [order.id]);
    if (order.status !== 'Completed') await addHistory(client, order.id, order.status, 'Completed', null, CUSTOMER_RECEIPT_NOTE);
    if (delivery) {
      await client.query(
        `UPDATE deliveries SET status = 'Delivered', delivered_at = COALESCE(delivered_at, now()), updated_at = now() WHERE id = $1`,
        [delivery.id]);
      await client.query(
        `INSERT INTO delivery_events (delivery_id, status, remarks) VALUES ($1, 'Delivered', $2)`, [delivery.id, CUSTOMER_RECEIPT_NOTE]);
    }
    await client.query('COMMIT');
    res.json({
      success: true,
      message: order.archived_at ? 'Order marked as received' : 'Order marked as completed',
      status: 'Completed',
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error marking order as received:', error);
    res.status(500).json({ success: false, message: 'Failed to mark order as received' });
  } finally {
    client.release();
  }
});

// Helper function to determine customer tracking stage
function getCustomerTrackingStage(status, receiptConfirmed = true) {
  const statusMap = {
    'Order Placed': 'Order Placed',
    'Order Paid': 'Order Paid',
    'To Be Packed': 'Order Paid', // Customer sees "Order Paid" with "Order is being prepared" label
    'Order Shipped Out': 'Order Shipped Out',
    'Ready for Delivery': 'Order Shipped Out', // Customer sees "Order Shipped Out"
    'Order Received': 'Order Received',
    'Completed': 'Order Received', // Customer sees "Order Received"
    'Cancelled': 'Cancelled'
  };

  const stage = statusMap[status] || 'Order Placed';
  // Completed by staff is still "shipped" to the customer until they confirm receipt.
  return stage === 'Order Received' && !receiptConfirmed ? 'Order Shipped Out' : stage;
}

// Helper function to get tracking steps with status
function getTrackingSteps(order, currentStage) {
  const steps = [
    {
      id: 'order-placed',
      title: 'Order Placed',
      description: 'Your order has been received and is being processed',
      completed: true,
      timestamp: order.order_placed_at,
      status: 'completed'
    },
    {
      id: 'order-paid',
      title: 'Order Paid',
      description: 'Payment confirmed and order is being prepared',
      completed: ['Order Paid', 'To Be Packed', 'Order Shipped Out', 'Ready for Delivery', 'Order Received', 'Completed'].includes(order.status),
      timestamp: order.order_paid_at,
      status: order.status === 'To Be Packed' ? 'preparing' : 
              ['Order Paid', 'To Be Packed', 'Order Shipped Out', 'Ready for Delivery', 'Order Received', 'Completed'].includes(order.status) ? 'completed' : 'pending',
      extraLabel: order.status === 'To Be Packed' ? 'Order is being prepared' : null
    },
    {
      id: 'order-shipped',
      title: 'Order Shipped Out',
      description: 'Your order is on its way to you',
      completed: ['Order Shipped Out', 'Ready for Delivery', 'Order Received', 'Completed'].includes(order.status),
      timestamp: order.order_shipped_at,
      status: ['Order Shipped Out', 'Ready for Delivery', 'Order Received', 'Completed'].includes(order.status) ? 'completed' : 'pending'
    },
    {
      id: 'order-received',
      title: 'Order Received',
      description: 'Your order has been delivered',
      // Needs the customer's own confirmation, not just a staff status change.
      completed: ['Order Received', 'Completed'].includes(order.status) && order.receipt_confirmed !== false,
      timestamp: order.order_received_at,
      status: ['Order Received', 'Completed'].includes(order.status) && order.receipt_confirmed !== false ? 'completed' : 'pending'
    }
  ];

  return steps;
}

// Staff: every order (live and archived)
async function getAllOrdersForEmployee(req, res) {
  try {
    const { rows } = await pool.query(withMessage(CUSTOMER_ORDER_SQL), [TRACKING_UNAVAILABLE_MESSAGE]);
    sortAndPage(req, res, rows);
  } catch (error) {
    console.error('Error fetching all orders for employee:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
}

module.exports = router;
