
const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const L = require('../db/legacy');
const { insertTestData, clearTestData } = require('../services/testData');
const requireTestDataAccess = require('../middleware/requireTestDataAccess');
const { getReplenishmentSuggestions } = require('../services/replenishment');
const { getMovementAnalysis } = require('../services/movementClassification');
const logger = require('../utils/logger');

// GET /api/inventory-reports/summary - Get inventory summary data
router.get('/summary', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        COUNT(*) as total_skus,
        SUM(quantity * unit_price) as total_value,
        AVG(quantity * unit_price) as avg_item_value,
        COUNT(CASE WHEN quantity <= COALESCE(reorder_level, CEIL(quantity * 0.2)) THEN 1 END) as low_stock_count,
        COUNT(CASE WHEN expiration IS NOT NULL AND expiration <= CURRENT_DATE + INTERVAL '30 days' THEN 1 END) as expiring_count
      FROM ${L.inventoryItems} inventory_items 
      WHERE is_active = true
    `);
    
    res.json({
      success: true,
      data: result.rows[0]
    });
  } catch (error) {
    console.error('Error fetching inventory summary:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch inventory summary' 
    });
  }
});

// GET /api/inventory-reports/category-breakdown - Get category breakdown
router.get('/category-breakdown', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        COALESCE(category, 'Uncategorized') as category,
        COUNT(*) as item_count,
        SUM(quantity * unit_price) as total_value,
        AVG(quantity * unit_price) as avg_value_per_item,
        SUM(quantity) as total_quantity
      FROM ${L.inventoryItems} inventory_items 
      WHERE is_active = true
      GROUP BY COALESCE(category, 'Uncategorized')
      ORDER BY total_value DESC
    `);
    
    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Error fetching category breakdown:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch category breakdown' 
    });
  }
});

// GET /api/inventory-reports/low-stock - Get low stock items
router.get('/low-stock', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        sku,
        name,
        category,
        quantity,
        unit_price,
        reorder_level,
        COALESCE(reorder_level, CEIL(quantity * 0.2)) as calculated_reorder_level,
        (quantity * unit_price) as total_value,
        last_updated
      FROM ${L.inventoryItems} inventory_items 
      WHERE is_active = true 
        AND quantity <= COALESCE(reorder_level, CEIL(quantity * 0.2))
      ORDER BY (quantity - COALESCE(reorder_level, CEIL(quantity * 0.2))) ASC
    `);
    
    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Error fetching low stock items:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch low stock items' 
    });
  }
});

// GET /api/inventory-reports/expiring - Get expiring items
router.get('/expiring', async (req, res) => {
  try {
    const { days = 30 } = req.query;
    
    const result = await pool.query(`
      SELECT 
        sku,
        name,
        category,
        quantity,
        unit_price,
        expiration,
        (quantity * unit_price) as total_value,
        (expiration - CURRENT_DATE) as days_until_expiration
      FROM ${L.inventoryItems} inventory_items
      WHERE is_active = true
        AND expiration IS NOT NULL
        AND expiration <= CURRENT_DATE + INTERVAL '${parseInt(days)} days'
      ORDER BY expiration ASC
    `);
    
    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Error fetching expiring items:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch expiring items' 
    });
  }
});

// GET /api/inventory-reports/movement - Get inventory movement data
router.get('/movement', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const hasRange = Boolean(startDate && endDate);

    const result = await pool.query(`
      SELECT
        i.sku,
        i.name,
        i.category,
        i.quantity as current_stock,
        COALESCE(SUM(CASE
          WHEN o.status NOT IN ('Order Received', 'Completed', 'Cancelled')
          THEN op.quantity
          ELSE 0
        END), 0) as ordered_quantity,
        COALESCE(SUM(CASE
          WHEN o.status IN ('Order Received', 'Completed')
          THEN op.quantity
          ELSE 0
        END), 0) as delivered_quantity,
        COALESCE(SUM(CASE
          WHEN o.status IN ('Order Received', 'Completed')
          THEN op.quantity * COALESCE(op.unit_price, i.unit_price)
          ELSE 0
        END), 0) as sales_value
      FROM ${L.inventoryItems} i
      LEFT JOIN ${L.allOrderProducts} op ON i.sku = op.sku
      LEFT JOIN ${L.allOrders} o ON op.order_id = o.order_id
        AND ($1::date IS NULL OR o.order_date BETWEEN $1::date AND $2::date)
      WHERE i.is_active = true
      GROUP BY i.sku, i.name, i.category, i.quantity
      ORDER BY sales_value DESC
    `, [hasRange ? startDate : null, hasRange ? endDate : null]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Error fetching inventory movement:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch inventory movement'
    });
  }
});

// GET /api/inventory-reports/abc-analysis - Get ABC analysis
router.get('/abc-analysis', async (req, res) => {
  try {
    const result = await pool.query(`
      WITH item_values AS (
        SELECT 
          sku,
          name,
          category,
          quantity,
          unit_price,
          (quantity * unit_price) as total_value,
          ROW_NUMBER() OVER (ORDER BY (quantity * unit_price) DESC) as rank,
          COUNT(*) OVER () as total_items
        FROM ${L.inventoryItems} inventory_items 
        WHERE is_active = true
      ),
      cumulative_values AS (
        SELECT 
          *,
          SUM(total_value) OVER (ORDER BY total_value DESC) as cumulative_value,
          (SUM(total_value) OVER (ORDER BY total_value DESC)) / (SUM(total_value) OVER ()) as cumulative_percentage
        FROM item_values
      )
      SELECT 
        sku,
        name,
        category,
        quantity,
        unit_price,
        total_value,
        rank,
        cumulative_percentage,
        CASE 
          WHEN cumulative_percentage <= 0.8 THEN 'A'
          WHEN cumulative_percentage <= 0.95 THEN 'B'
          ELSE 'C'
        END as abc_category
      FROM cumulative_values
      ORDER BY total_value DESC
    `);
    
    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Error fetching ABC analysis:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch ABC analysis' 
    });
  }
});

// GET /api/inventory-reports/turnover - Get inventory turnover analysis
router.get('/turnover', async (req, res) => {
  try {
    const months = Math.max(1, parseInt(req.query.months, 10) || 12);

    const result = await pool.query(`
      WITH monthly_sales AS (
        SELECT
          DATE_TRUNC('month', o.order_date) as month,
          SUM(op.quantity * COALESCE(op.unit_price, i.unit_price)) as monthly_sales
        FROM ${L.allOrders} o
        JOIN ${L.allOrderProducts} op ON o.order_id = op.order_id
        JOIN ${L.inventoryItems} i ON op.sku = i.sku
        WHERE o.status IN ('Order Received', 'Completed')
          AND o.order_date >= CURRENT_DATE - ($1::int * INTERVAL '1 month')
        GROUP BY DATE_TRUNC('month', o.order_date)
      ),
      avg_inventory AS (
        SELECT AVG(quantity * unit_price) as avg_inventory_value
        FROM ${L.inventoryItems} inventory_items
        WHERE is_active = true
      )
      SELECT
        ms.month,
        ms.monthly_sales,
        ai.avg_inventory_value,
        CASE
          WHEN ai.avg_inventory_value > 0
          THEN ms.monthly_sales / ai.avg_inventory_value
          ELSE 0
        END as turnover_ratio
      FROM monthly_sales ms
      CROSS JOIN avg_inventory ai
      ORDER BY ms.month DESC
    `, [months]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Error fetching turnover analysis:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch turnover analysis'
    });
  }
});

// GET /api/inventory-reports/supplier-performance - Get supplier performance
router.get('/supplier-performance', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        s.supplier_id,
        s.name as supplier_name,
        COUNT(i.sku) as item_count,
        SUM(i.quantity * i.unit_price) as total_value,
        AVG(i.quantity * i.unit_price) as avg_item_value,
        AVG(i.lead_time_days) as avg_lead_time,
        COUNT(CASE WHEN i.quantity <= COALESCE(i.reorder_level, CEIL(i.quantity * 0.2)) THEN 1 END) as low_stock_items
      FROM ${L.suppliers} s
      LEFT JOIN ${L.inventoryItems} i ON s.supplier_id = i.supplier_id AND i.is_active = true
      GROUP BY s.supplier_id, s.name
      HAVING COUNT(i.sku) > 0
      ORDER BY total_value DESC
    `);
    
    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Error fetching supplier performance:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch supplier performance' 
    });
  }
});

// GET /api/inventory-reports/movement-analysis - Get fast/slow moving items analysis
// Movement categories are classified on units-per-DAY, not absolute units sold.
// The previous thresholds (>50 = FAST_MOVING) were not normalised by the lookback
// window, so "fast-moving" silently meant something different at days=30 than at
// days=90. These constants reproduce the original intent at the 90-day default.
const SLOW_MOVING_MAX_PER_DAY = 10.0 / 90.0;      // <= 10 units per 90 days
const MODERATE_MOVING_MAX_PER_DAY = 50.0 / 90.0;  // <= 50 units per 90 days

router.get('/movement-analysis', async (req, res) => {
  try {
    const days = Math.max(1, parseInt(req.query.days, 10) || 90);
    const rows = await getMovementAnalysis(pool, days);
    res.json({
      success: true,
      data: rows
    });
  } catch (error) {
    console.error('Error fetching movement analysis:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch movement analysis'
    });
  }
});

// GET /api/inventory-reports/replenishment-suggestions - Reorder-point recommendations
//
// Formula lives in services/replenishment.js (shared with the analytics work-queue
// endpoint so the reorder logic exists in exactly one place). This does NOT create
// supplier orders and does NOT auto-submit anything — it only produces alerts for a
// human to act on, per the approved business rules.
router.get('/replenishment-suggestions', async (req, res) => {
  try {
    const data = await getReplenishmentSuggestions(pool, req.query.days);
    res.json({
      success: true,
      data
    });
  } catch (error) {
    console.error('Error fetching replenishment suggestions:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch replenishment suggestions'
    });
  }
});

// GET /api/inventory-reports/advanced-analytics - Get comprehensive inventory analytics
router.get('/advanced-analytics', async (req, res) => {
  try {
    const days = Math.max(1, parseInt(req.query.days, 10) || 90);

    const result = await pool.query(`
      WITH recent_order_products AS (
        -- Date/status filter applied BEFORE joining to inventory_items, so the
        -- join below is bounded by the requested window instead of scanning
        -- every historical order line for every SKU on every request.
        SELECT op.sku, op.order_id, op.quantity, op.unit_price, op.cost_price
        FROM ${L.allOrderProducts} op
        JOIN ${L.allOrders} o ON op.order_id = o.order_id
        WHERE o.status IN ('Order Received', 'Completed')
          AND o.order_date >= CURRENT_DATE - ($1::int * INTERVAL '1 day')
      ),
      inventory_metrics AS (
        SELECT
          i.sku,
          i.name,
          i.category,
          i.quantity as current_stock,
          i.unit_price,
          i.cost_price,
          i.reorder_level,
          i.supplier_id,
          s.name as supplier_name,
          COALESCE(SUM(rop.quantity), 0) as sold_quantity,
          COALESCE(SUM(rop.quantity * COALESCE(rop.unit_price, i.unit_price)), 0) as sales_value,
          -- cost of goods sold, and the quantity it actually covers, so an unknown
          -- cost on some lines does not silently understate the average cost
          COALESCE(SUM(CASE
            WHEN rop.cost_price IS NOT NULL THEN rop.quantity * rop.cost_price ELSE 0
          END), 0) as cost_of_goods,
          COALESCE(SUM(CASE
            WHEN rop.cost_price IS NOT NULL THEN rop.quantity ELSE 0
          END), 0) as qty_with_known_cost,
          COUNT(DISTINCT rop.order_id) as order_count,
          AVG(rop.quantity) as avg_order_quantity
        FROM ${L.inventoryItems} i
        LEFT JOIN recent_order_products rop ON rop.sku = i.sku
        LEFT JOIN ${L.suppliers} s ON i.supplier_id = s.supplier_id
        WHERE i.is_active = true
        GROUP BY i.sku, i.name, i.category, i.quantity, i.unit_price, i.cost_price,
                 i.reorder_level, i.supplier_id, s.name
      ),
      derived AS (
        SELECT
          *,
          (current_stock * unit_price) as inventory_value,
          (sold_quantity::numeric / $1::numeric) as daily_velocity,
          CASE
            WHEN sold_quantity > 0 THEN sales_value / sold_quantity
            ELSE unit_price
          END as avg_selling_price,
          -- effective unit cost: line snapshot first, then the product's own cost,
          -- then NULL (unknown) -- never 0, which would fake a 100% margin
          COALESCE(
            CASE WHEN qty_with_known_cost > 0
                 THEN cost_of_goods / qty_with_known_cost END,
            NULLIF(cost_price, 0)
          ) as effective_unit_cost
        FROM inventory_metrics
      ),
      analytics_calculations AS (
        SELECT
          *,
          CASE
            WHEN daily_velocity > 0 THEN current_stock::numeric / daily_velocity
            ELSE NULL
          END as days_of_supply,
          (sold_quantity::numeric / NULLIF(current_stock, 0)) as turnover_ratio,
          CASE
            WHEN sold_quantity = 0 THEN 'DEAD_STOCK'
            WHEN daily_velocity <= ${SLOW_MOVING_MAX_PER_DAY} THEN 'SLOW_MOVING'
            WHEN daily_velocity <= ${MODERATE_MOVING_MAX_PER_DAY} THEN 'MODERATE_MOVING'
            ELSE 'FAST_MOVING'
          END as movement_category,
          CASE
            WHEN current_stock <= COALESCE(reorder_level, CEIL(current_stock * 0.2)) THEN 'LOW_STOCK'
            WHEN current_stock <= COALESCE(reorder_level, CEIL(current_stock * 0.2)) * 1.5 THEN 'MEDIUM_STOCK'
            ELSE 'HIGH_STOCK'
          END as stock_level,
          (avg_selling_price - effective_unit_cost) as profit_margin,
          CASE
            WHEN effective_unit_cost IS NOT NULL AND avg_selling_price > 0
              THEN ((avg_selling_price - effective_unit_cost) / avg_selling_price) * 100
            ELSE NULL
          END as profit_margin_percentage
        FROM derived
      )
      SELECT
        sku,
        name,
        category,
        current_stock,
        unit_price,
        cost_price,
        reorder_level,
        supplier_name,
        sold_quantity,
        sales_value,
        order_count,
        ROUND(avg_order_quantity::numeric, 2) as avg_order_quantity,
        inventory_value,
        ROUND(avg_selling_price::numeric, 2) as avg_selling_price,
        ROUND(effective_unit_cost::numeric, 2) as effective_unit_cost,
        ROUND(daily_velocity::numeric, 3) as daily_velocity,
        ROUND(days_of_supply::numeric, 1) as days_of_supply,
        ROUND(turnover_ratio::numeric, 2) as turnover_ratio,
        movement_category,
        stock_level,
        ROUND(profit_margin::numeric, 2) as profit_margin,
        ROUND(profit_margin_percentage::numeric, 1) as profit_margin_percentage
      FROM analytics_calculations
      ORDER BY sales_value DESC
    `, [days]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Error fetching advanced analytics:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch advanced analytics'
    });
  }
});

// Test data endpoints for development/testing
router.post('/test-data/insert', requireTestDataAccess(), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const data = await insertTestData(client, 'TEST-INV', req.user?.user_id);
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

router.get('/stock-flow', async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 7), 180);
    const result = await pool.query(`
      SELECT
        DATE_TRUNC('day', created_at)::date AS day,
        COALESCE(SUM(quantity_change) FILTER (WHERE quantity_change > 0), 0) AS stock_in,
        COALESCE(-SUM(quantity_change) FILTER (WHERE quantity_change < 0), 0) AS stock_out
      FROM ${L.stockMovements} stock_movements
      WHERE created_at >= CURRENT_DATE - $1::int
      GROUP BY 1
      ORDER BY 1
    `, [days]);

    res.json({
      success: true,
      data: result.rows.map(r => ({
        date: typeof r.day.getFullYear === 'function'
          ? `${r.day.getFullYear()}-${String(r.day.getMonth()+1).padStart(2,'0')}-${String(r.day.getDate()).padStart(2,'0')}`
          : r.day,
        stockIn:  Number(r.stock_in),
        stockOut: Number(r.stock_out),
      })),
    });
  } catch (error) {
    logger.error('inventory_reports_stock_flow_failed', { err: error });
    res.status(500).json({ success: false, message: 'Failed to fetch stock flow' });
  }
});

module.exports = router;
