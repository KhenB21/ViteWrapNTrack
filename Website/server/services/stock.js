// One place that changes stock: updates products.stock_on_hand and writes the
// matching stock_movements row in the same transaction, so the two never disagree.

const OLD_TYPE = { in: 'STOCK_IN', out: 'STOCK_OUT', adjust: 'STOCK_ADJUSTED', order: 'ORDER', return: 'RETURN' };

/**
 * @param client  a pg client inside a transaction
 * @param opts    { productId, type: 'in'|'out'|'adjust'|'order'|'return', change (signed int),
 *                  reason, orderId?, supplierOrderId?, staffId? }
 * @returns       { previous, current }
 */
async function moveStock(client, { productId, type, change, reason, orderId = null, supplierOrderId = null, staffId = null }) {
  const qty = Number(change);
  if (!Number.isInteger(qty) || qty === 0) return null;
  const { rows } = await client.query('SELECT stock_on_hand FROM products WHERE id = $1 FOR UPDATE', [productId]);
  if (!rows.length) {
    const err = new Error('Product not found');
    err.status = 404;
    throw err;
  }
  const previous = Number(rows[0].stock_on_hand);
  const current = previous + qty;
  if (current < 0) {
    const err = new Error('Not enough stock');
    err.status = 400;
    err.code = 'INSUFFICIENT_STOCK';
    throw err;
  }
  await client.query('UPDATE products SET stock_on_hand = $1 WHERE id = $2', [current, productId]);
  await client.query(
    `INSERT INTO stock_movements (product_id, type, quantity_change, reason, order_id, supplier_order_id, staff_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [productId, type, qty, reason || type, orderId, supplierOrderId, toStaffId(staffId)]
  );
  return { previous, current };
}

// Old movement rows: movement_type, quantity (always positive), previous/new quantity.
// previous/new are worked out from the running total, so they are not stored twice.
const movementsSql = `
  SELECT m.id,
         p.sku AS product_id,
         CASE m.type WHEN 'in' THEN 'STOCK_IN' WHEN 'out' THEN 'STOCK_OUT' WHEN 'adjust' THEN 'STOCK_ADJUSTED'
                     WHEN 'order' THEN 'ORDER' ELSE 'RETURN' END AS movement_type,
         m.type,
         ABS(m.quantity_change) AS quantity,
         m.quantity_change,
         SUM(m.quantity_change) OVER w - m.quantity_change AS previous_quantity,
         SUM(m.quantity_change) OVER w AS new_quantity,
         m.reason,
         s.username AS performed_by,
         m.order_id,
         m.supplier_order_id,
         m.created_at
  FROM stock_movements m
  JOIN products p ON p.id = m.product_id
  LEFT JOIN staff s ON s.id = m.staff_id
`;
const movementsWindow = 'WINDOW w AS (PARTITION BY m.product_id ORDER BY m.created_at, m.id)';

// JWT user_id is the staff id. Anything that is not a number is ignored.
function toStaffId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Find a category by name, or add it. Returns its id. */
async function categoryId(client, name) {
  const clean = String(name || '').trim();
  if (!clean) return null;
  const found = await client.query('SELECT id FROM categories WHERE lower(name) = lower($1)', [clean]);
  if (found.rows.length) return found.rows[0].id;
  const slug = clean.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'category';
  const made = await client.query(
    `INSERT INTO categories (name, slug, sort_order)
     VALUES ($1, $2 || CASE WHEN EXISTS (SELECT 1 FROM categories WHERE slug = $2) THEN '-' || floor(random()*1000)::text ELSE '' END,
             (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM categories))
     RETURNING id`,
    [clean, slug]
  );
  return made.rows[0].id;
}

module.exports = { moveStock, movementsSql, movementsWindow, toStaffId, categoryId, OLD_TYPE };
