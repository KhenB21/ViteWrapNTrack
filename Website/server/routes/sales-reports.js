const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const L = require('../db/legacy');
const { insertTestData, clearTestData } = require('../services/testData');
const requireTestDataAccess = require('../middleware/requireTestDataAccess');
const { TARGET_PROFIT_MARGIN, paidSalesCtes, getPaidSalesTotals } = require('../services/salesMetrics');

// Revenue/profit on every endpoint here come from PAID invoices by payment date —
// see services/salesMetrics.js. Order counts and statuses still use the order date.

// GET /api/sales-reports/overview - Get sales overview data
router.get('/overview', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    // Default to today if no dates provided
    const today = new Date();
    const defaultStartDate = startDate || today.toISOString().split('T')[0];
    const defaultEndDate = endDate || today.toISOString().split('T')[0];

    console.log('Fetching sales overview for period:', defaultStartDate, 'to', defaultEndDate);

    // Orders placed in the period (counts, customers, units) — not used for revenue.
    const salesOverview = await pool.query(`
      WITH period_orders AS (
        SELECT
          o.order_id,
          o.name,
          o.customer_id,
          o.status,
          SUM(op.quantity) as total_quantity
        FROM ${L.allOrders} o
        LEFT JOIN ${L.allOrderProducts} op ON o.order_id = op.order_id
        WHERE o.order_date::date BETWEEN $1 AND $2
        GROUP BY o.order_id, o.name, o.customer_id, o.status
      )
      SELECT
        COUNT(*) as total_orders,
        COALESCE(SUM(CASE
          WHEN status IN ('Order Received', 'Completed')
          THEN total_quantity
          ELSE 0
        END), 0) as total_units_sold,
        COUNT(DISTINCT COALESCE(customer_id::text, lower(trim(name)))) as total_customers
      FROM period_orders
    `, [defaultStartDate, defaultEndDate]);

    // Get orders by status — grouped by the *actual* status strings used in the
    // orders table (Order Placed, Order Paid, To Be Packed, Order Shipped Out,
    // Ready for Delivery, Order Received, Completed, Cancelled), not a fixed
    // pending/delivered/completed bucket set that most of those never matched.
    const ordersByStatus = await pool.query(`
      SELECT
        status,
        COUNT(*) as count
      FROM ${L.allOrders} all_orders
      WHERE order_date::date BETWEEN $1 AND $2
      GROUP BY status
      ORDER BY count DESC
    `, [defaultStartDate, defaultEndDate]);

    // Balance still owed on OPEN orders placed in the period. Cancelled orders
    // owe nothing (unpaid invoices are voided, the deposit is kept) and a
    // Completed order is paid in full by rule — same scope as
    // services/receivables.js.
    const paymentSummary = await pool.query(`
      SELECT
        COALESCE(SUM(GREATEST(o.total_cost - pay.amount_paid, 0)), 0) as outstanding_amount
      FROM ${L.allOrders} o
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(i.amount_paid), 0) as amount_paid
        FROM ${L.invoices} i
        WHERE i.order_id = o.order_id::text AND i.status = 'PAID'
      ) pay ON true
      WHERE o.order_date::date BETWEEN $1 AND $2
        AND o.status NOT IN ('Cancelled', 'Completed')
    `, [defaultStartDate, defaultEndDate]);

    // Get previous period data for trend calculation
    const previousPeriodStart = new Date(defaultStartDate);
    const previousPeriodEnd = new Date(defaultEndDate);
    const periodLength = Math.ceil((new Date(defaultEndDate) - new Date(defaultStartDate)) / (1000 * 60 * 60 * 24));

    previousPeriodStart.setDate(previousPeriodStart.getDate() - periodLength - 1);
    previousPeriodEnd.setDate(previousPeriodEnd.getDate() - periodLength - 1);
    const previousStart = previousPeriodStart.toISOString().split('T')[0];
    const previousEnd = previousPeriodEnd.toISOString().split('T')[0];

    const previousOrders = await pool.query(`
      SELECT COUNT(*) as total_orders
      FROM ${L.allOrders} o
      WHERE o.order_date::date BETWEEN $1 AND $2
    `, [previousStart, previousEnd]);

    // Money received in this period and the one before it.
    const [paid, previousPaid] = await Promise.all([
      getPaidSalesTotals(pool, defaultStartDate, defaultEndDate),
      getPaidSalesTotals(pool, previousStart, previousEnd),
    ]);

    const currentData = salesOverview.rows[0];
    const previousData = previousOrders.rows[0];

    // Calculate trends
    const revenueTrend = calculateTrend(paid.revenue, previousPaid.revenue);
    const ordersTrend = calculateTrend(Number(currentData.total_orders), Number(previousData.total_orders));
    const profitTrend = calculateTrend(paid.profit, previousPaid.profit);

    // Average received per order that paid something in the period
    const avgOrderValue = paid.paidOrders > 0 ? paid.revenue / paid.paidOrders : 0;

    // Orders by status — real status strings as counted, e.g.
    // { "Order Placed": 3, "Completed": 10, "Cancelled": 2 }
    const statusData = {};
    ordersByStatus.rows.forEach(row => {
      statusData[row.status] = parseInt(row.count, 10);
    });
    const completedCount = statusData['Completed'] || 0;
    const cancelledCount = statusData['Cancelled'] || 0;
    const pendingCount = Object.entries(statusData)
      .filter(([status]) => status !== 'Completed' && status !== 'Cancelled')
      .reduce((sum, [, count]) => sum + count, 0);

    const payments = paymentSummary.rows[0];

    const responseData = {
      revenueBasis: 'paid_invoices',
      totalRevenue: paid.revenue,
      totalOrders: parseInt(currentData.total_orders) || 0,
      paidOrders: paid.paidOrders,
      avgOrderValue: parseFloat(avgOrderValue) || 0,
      totalProfit: paid.profit,
      profitMarginPct: paid.profitMarginPct,
      actualMarginPct: paid.actualMarginPct,
      targetMarginPct: Math.round(TARGET_PROFIT_MARGIN * 100),
      // Orders whose profit used the target margin because a product cost is missing.
      estimatedProfitOrders: paid.estimatedOrders,
      totalUnitsSold: parseInt(currentData.total_units_sold) || 0,
      totalCustomers: parseInt(currentData.total_customers) || 0,
      completedOrders: completedCount,
      cancelledOrders: cancelledCount,
      pendingOrders: pendingCount,
      paidAmount: paid.revenue,
      // Non-refundable down payments kept from cancelled orders (part of totalRevenue).
      cancelledOrderRevenue: paid.cancelledRevenue,
      cancelledRevenueOrders: paid.cancelledRevenueOrders,
      outstandingAmount: parseFloat(payments.outstanding_amount) || 0,
      ordersByStatus: statusData,
      revenueTrend,
      ordersTrend,
      profitTrend,
      period: {
        startDate: defaultStartDate,
        endDate: defaultEndDate
      }
    };

    res.json({
      success: true,
      data: responseData
    });

  } catch (error) {
    console.error('Error fetching sales overview:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch sales overview',
      error: error.message
    });
  }
});

// GET /api/sales-reports/top-products - Get top selling products
//
// Each payment is shared across its order's products in proportion to their value
// (qty × unit_price). Units count once per order, when its down payment is paid.
router.get('/top-products', async (req, res) => {
  try {
    const { startDate, endDate, limit = 10 } = req.query;

    const today = new Date();
    const defaultStartDate = startDate || today.toISOString().split('T')[0];
    const defaultEndDate = endDate || today.toISOString().split('T')[0];

    const result = await pool.query(`
      WITH ${paidSalesCtes()},
      lines AS (
        SELECT
          op.order_id::text AS order_id,
          op.sku,
          op.quantity,
          COALESCE(op.unit_price, i.unit_price) AS unit_price
        FROM ${L.allOrderProducts} op
        JOIN ${L.inventoryItems} i ON op.sku = i.sku
        WHERE op.order_id::text IN (SELECT order_id FROM payments)
      ),
      order_values AS (
        SELECT order_id, SUM(quantity * unit_price) AS goods_value
        FROM lines
        GROUP BY order_id
      ),
      product_sales AS (
        SELECT
          l.sku,
          SUM(p.amount * (l.quantity * l.unit_price) / NULLIF(v.goods_value, 0)) AS sales_value,
          SUM(p.amount * p.margin_rate * (l.quantity * l.unit_price) / NULLIF(v.goods_value, 0)) AS gross_margin,
          SUM(CASE WHEN p.invoice_type = 'DOWN_PAYMENT' THEN l.quantity ELSE 0 END) AS units_sold
        FROM priced_payments p
        JOIN lines l ON l.order_id = p.order_id
        JOIN order_values v ON v.order_id = p.order_id
        -- A cancelled order's products were restocked, not sold; its kept
        -- deposit is reported as cancelled-order revenue, not product sales.
        WHERE NOT p.is_cancelled
        GROUP BY l.sku
      )
      SELECT
        i.sku,
        i.name,
        i.category,
        i.unit_price,
        COALESCE(ps.units_sold, 0) as units_sold,
        ROUND(COALESCE(ps.sales_value, 0), 2) as sales_value,
        i.unit_price as avg_price,
        ROUND(ps.gross_margin, 2) as gross_margin
      FROM product_sales ps
      JOIN ${L.inventoryItems} i ON i.sku = ps.sku
      WHERE COALESCE(ps.sales_value, 0) > 0
      ORDER BY sales_value DESC, units_sold DESC
      LIMIT $4
    `, [defaultStartDate, defaultEndDate, TARGET_PROFIT_MARGIN, parseInt(limit, 10) || 10]);

    res.json({
      success: true,
      data: result.rows
    });

  } catch (error) {
    console.error('Error fetching top products:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch top products',
      error: error.message
    });
  }
});

// GET /api/sales-reports/customer-analysis - Get customer analysis
// Customers ranked by what they actually paid in the period.
router.get('/customer-analysis', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    const today = new Date();
    const defaultStartDate = startDate || today.toISOString().split('T')[0];
    const defaultEndDate = endDate || today.toISOString().split('T')[0];

    // Get customer analysis data
    const customerData = await pool.query(`
      WITH ${paidSalesCtes()},
      customer_orders AS (
        SELECT
          o.name,
          o.email_address,
          o.telephone,
          COUNT(DISTINCT p.order_id) as order_count,
          SUM(p.amount) as total_spent,
          MAX(o.order_date) as last_order_date,
          MIN(o.order_date) as first_order_date
        FROM priced_payments p
        JOIN ${L.allOrders} o ON o.order_id::text = p.order_id
        GROUP BY o.name, o.email_address, o.telephone
      )
      SELECT
        name,
        email_address,
        telephone,
        order_count,
        ROUND(total_spent, 2) as total_spent,
        ROUND(total_spent / NULLIF(order_count, 0), 2) as avg_order_value,
        last_order_date,
        first_order_date,
        CASE
          WHEN order_count = 1 THEN 'New'
          WHEN order_count BETWEEN 2 AND 5 THEN 'Regular'
          ELSE 'VIP'
        END as customer_type
      FROM customer_orders
      ORDER BY total_spent DESC
    `, [defaultStartDate, defaultEndDate, TARGET_PROFIT_MARGIN]);

    // Get summary statistics
    const summary = await pool.query(`
      WITH ${paidSalesCtes()}
      SELECT
        COUNT(DISTINCT COALESCE(o.customer_id::text, lower(trim(o.name)))) as total_customers,
        COUNT(DISTINCT p.order_id) as total_orders,
        ROUND(COALESCE(SUM(p.amount), 0) / NULLIF(COUNT(DISTINCT p.order_id), 0), 2) as avg_order_value,
        ROUND(COALESCE(SUM(p.amount), 0), 2) as total_revenue
      FROM priced_payments p
      JOIN ${L.allOrders} o ON o.order_id::text = p.order_id
    `, [defaultStartDate, defaultEndDate, TARGET_PROFIT_MARGIN]);

    res.json({
      success: true,
      data: {
        customers: customerData.rows,
        summary: summary.rows[0]
      }
    });

  } catch (error) {
    console.error('Error fetching customer analysis:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch customer analysis',
      error: error.message
    });
  }
});

// GET /api/sales-reports/trends - Get sales trends over time
// revenue/profit per bucket come from payments; order_count is orders placed.
router.get('/trends', async (req, res) => {
  try {
    const { startDate, endDate, groupBy = 'day' } = req.query;

    const today = new Date();
    const defaultStartDate = startDate || new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const defaultEndDate = endDate || today.toISOString().split('T')[0];

    // Both sides bucket plain (time-zone-free) values the same way so rows line up.
    const bucket = (column) => {
      switch (groupBy) {
        case 'hour':
          return `DATE_TRUNC('hour', ${column})`;
        case 'week':
          return `DATE_TRUNC('week', ${column})::date`;
        case 'month':
          return `DATE_TRUNC('month', ${column})::date`;
        default:
          return `(${column})::date`;
      }
    };

    const [ordersResult, paymentsResult] = await Promise.all([
      pool.query(`
        SELECT
          ${bucket('o.order_date::timestamp')} as period,
          COUNT(*) as order_count,
          COUNT(DISTINCT COALESCE(o.customer_id::text, lower(trim(o.name)))) as unique_customers
        FROM ${L.allOrders} o
        WHERE o.order_date::date BETWEEN $1 AND $2
        GROUP BY 1
      `, [defaultStartDate, defaultEndDate]),
      pool.query(`
        WITH ${paidSalesCtes()}
        SELECT
          ${bucket('paid_local')} as period,
          ROUND(SUM(amount), 2) as revenue,
          ROUND(SUM(amount * margin_rate), 2) as profit,
          COUNT(DISTINCT order_id) as paid_orders
        FROM priced_payments
        GROUP BY 1
      `, [defaultStartDate, defaultEndDate, TARGET_PROFIT_MARGIN]),
    ]);

    const keyOf = (value) => (value instanceof Date ? value.toISOString() : String(value));
    const rows = new Map();
    const rowFor = (period) => {
      const key = keyOf(period);
      if (!rows.has(key)) {
        rows.set(key, { period, order_count: 0, revenue: 0, profit: 0, paid_orders: 0, unique_customers: 0 });
      }
      return rows.get(key);
    };

    ordersResult.rows.forEach((r) => {
      const row = rowFor(r.period);
      row.order_count = Number(r.order_count) || 0;
      row.unique_customers = Number(r.unique_customers) || 0;
    });
    paymentsResult.rows.forEach((r) => {
      const row = rowFor(r.period);
      row.revenue = Number(r.revenue) || 0;
      row.profit = Number(r.profit) || 0;
      row.paid_orders = Number(r.paid_orders) || 0;
    });

    const data = Array.from(rows.values()).sort((a, b) => new Date(a.period) - new Date(b.period));

    res.json({
      success: true,
      data
    });

  } catch (error) {
    console.error('Error fetching sales trends:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch sales trends',
      error: error.message
    });
  }
});

// GET /api/sales-reports/recent - Recent orders for the Sales Overview "Recent Sales" table
router.get('/recent', async (req, res) => {
  try {
    const { limit = 10 } = req.query;

    const result = await pool.query(`
      SELECT
        o.order_id,
        o.name as customer_name,
        o.order_date,
        o.total_cost,
        o.status,
        COALESCE(pay.amount_paid, 0) as amount_paid,
        CASE
          WHEN o.status = 'Cancelled' THEN 'N/A'
          WHEN COALESCE(pay.amount_paid, 0) >= o.total_cost AND o.total_cost > 0 THEN 'Fully Paid'
          WHEN COALESCE(pay.amount_paid, 0) > 0 THEN 'Partially Paid'
          ELSE 'Unpaid'
        END as payment_status
      FROM ${L.allOrders} o
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(i.amount_paid), 0) as amount_paid
        FROM ${L.invoices} i
        WHERE i.order_id = o.order_id::text AND i.status <> 'CANCELLED'
      ) pay ON true
      ORDER BY o.order_date DESC
      LIMIT $1
    `, [parseInt(limit, 10)]);

    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('Error fetching recent sales:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch recent sales',
      error: error.message
    });
  }
});

// POST /api/sales-reports/test-data/insert - Realistic temporary sales test data
//
// Spreads orders across the last 60 days, several statuses, and several
// customers/products, so the Sales Overview trend chart, orders-by-status
// breakdown, top-products, and customer-analysis sections all have
// meaningful variation to render instead of flat/empty data. Uses the same
// TEST- prefixed inventory items the Inventory Report test-data seeds (or
// creates them here if they don't exist yet), so it can be run independently.
router.post('/test-data/insert', requireTestDataAccess(), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const data = await insertTestData(client, 'TEST-SALE', req.user?.user_id);
    await client.query('COMMIT');
    res.json({ success: true, message: 'Test data inserted successfully', data });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error inserting test data:', error);
    res.status(500).json({ success: false, message: 'Failed to insert test data', error: error.message });
  } finally {
    client.release();
  }
});

router.post('/test-data/clear', requireTestDataAccess(), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await clearTestData(client, 'TEST-');
    await client.query('COMMIT');
    res.json({ success: true, message: 'Test data cleared successfully' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error clearing test data:', error);
    res.status(500).json({ success: false, message: 'Failed to clear test data', error: error.message });
  } finally {
    client.release();
  }
});

function calculateTrend(current, previous) {
  if (!previous || previous === 0) return 'stable';
  const change = ((current - previous) / previous) * 100;
  if (change > 5) return 'up';
  if (change < -5) return 'down';
  return 'stable';
}

module.exports = router;
