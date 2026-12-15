// Sample data for the report pages ("Insert test data" buttons). Everything it adds is
// tagged so "Clear test data" removes exactly that: products with SKU TEST-..., orders whose
// number starts with the given prefix, and customers with a @wnt-test.example email.
const { createOrder } = require('./orders');
const { moveStock, categoryId } = require('./stock');
const { hasStockDeducted } = require('./orderStock');

const TEST_PRODUCTS = [
  { sku: 'TEST-GFT-001', name: 'Premium Gift Box', category: 'Gift Boxes', quantity: 120, price: 350, cost: 105, reorder: 30 },
  { sku: 'TEST-GFT-002', name: 'Kraft Gift Box', category: 'Gift Boxes', quantity: 8, price: 180, cost: 60, reorder: 20 },
  { sku: 'TEST-RIB-001', name: 'Satin Ribbon (5m roll)', category: 'Wrapping Supplies', quantity: 0, price: 95, cost: 30, reorder: 25 },
  { sku: 'TEST-MUG-001', name: 'Personalized Mug', category: 'Personalized Gifts', quantity: 45, price: 275, cost: 82.5, reorder: 15 },
  { sku: 'TEST-KEY-001', name: 'Acrylic Keychain', category: 'Personalized Gifts', quantity: 3, price: 65, cost: 20, reorder: 20 },
  { sku: 'TEST-FLR-001', name: 'Floral Gift Set', category: 'Gift Sets', quantity: 15, price: 620, cost: 310, reorder: 10 },
  { sku: 'TEST-WED-001', name: 'Wedding Invitation Set', category: 'Wedding', quantity: 72, price: 45, cost: 13.5, reorder: 50 },
  { sku: 'TEST-COR-001', name: 'Corporate Gift Bundle', category: 'Corporate', quantity: 22, price: 950, cost: 380, reorder: 8 },
  { sku: 'TEST-TOT-001', name: 'Custom Tote Bag', category: 'Personalized Gifts', quantity: 60, price: 220, cost: 66, reorder: 15 },
  { sku: 'TEST-CRD-001', name: 'Greeting Card', category: 'Wrapping Supplies', quantity: 200, price: 25, cost: 8, reorder: 40 },
  { sku: 'TEST-WRP-001', name: 'Gift Wrapping Paper', category: 'Wrapping Supplies', quantity: 5, price: 55, cost: 18, reorder: 30 },
  { sku: 'TEST-STK-001', name: 'Decorative Sticker Set', category: 'Wrapping Supplies', quantity: 0, price: 40, cost: 12, reorder: 25 },
];

// [number suffix, customer, status, days ago, [[sku, qty], ...]]
const TEST_ORDERS = [
  ['001', 'Anna', 'Completed', 2, [['TEST-GFT-001', 2], ['TEST-CRD-001', 4]]],
  ['002', 'Anna', 'Completed', 9, [['TEST-FLR-001', 1]]],
  ['003', 'Anna', 'Completed', 20, [['TEST-MUG-001', 1]]],
  ['004', 'Ben', 'Completed', 4, [['TEST-COR-001', 2]]],
  ['005', 'Ben', 'Order Received', 15, [['TEST-TOT-001', 2]]],
  ['006', 'Carla', 'Completed', 1, [['TEST-GFT-001', 1]]],
  ['007', 'Diego', 'To Be Packed', 0, [['TEST-WED-001', 4]]],
  ['008', 'Diego', 'Order Placed', 6, [['TEST-TOT-001', 1]]],
  ['009', 'Elena', 'Cancelled', 30, [['TEST-FLR-001', 1]]],
  ['010', 'Elena', 'Completed', 45, [['TEST-GFT-001', 2]]],
  ['011', 'Fabio', 'Completed', 55, [['TEST-COR-001', 1]]],
  ['012', 'Gia', 'Order Shipped Out', 3, [['TEST-MUG-001', 1], ['TEST-KEY-001', 2]]],
  ['013', 'Hana', 'Completed', 0, [['TEST-GFT-001', 1], ['TEST-WRP-001', 3]]],
  ['014', 'Ivan', 'Completed', 70, [['TEST-CRD-001', 20], ['TEST-GFT-002', 3]]],
  ['015', 'Jun', 'Completed', 85, [['TEST-STK-001', 5], ['TEST-RIB-001', 4]]],
];

const PAID = ['Order Paid', 'To Be Packed', 'Ready for Delivery', 'Order Shipped Out', 'Order Received', 'Completed'];

async function insertTestData(client, prefix = 'TEST-SALE', staffId = null) {
  const ids = {};
  for (const p of TEST_PRODUCTS) {
    const cat = await categoryId(client, p.category);
    const { rows } = await client.query(
      `INSERT INTO products (sku, name, description, category_id, selling_price, cost_price, reorder_level, stock_on_hand)
       VALUES ($1, $2, 'Temporary test data — safe to delete', $3, $4, $5, $6, 0)
       ON CONFLICT (sku) DO UPDATE SET name = EXCLUDED.name RETURNING id, stock_on_hand`,
      [p.sku, p.name, cat, p.price, p.cost, p.reorder]);
    ids[p.sku] = rows[0].id;
    // Starting stock (plus what the orders below take) comes in as a stock-in 100 days ago.
    const used = TEST_ORDERS.filter((o) => hasStockDeducted(o[2]))
      .flatMap((o) => o[4]).filter(([sku]) => sku === p.sku).reduce((n, [, q]) => n + q, 0);
    const need = p.quantity + used - Number(rows[0].stock_on_hand);
    if (need > 0) {
      await moveStock(client, { productId: rows[0].id, type: 'in', change: need, reason: 'Test data stock', staffId });
      await client.query(
        `UPDATE stock_movements SET created_at = now() - interval '100 days'
         WHERE id = (SELECT max(id) FROM stock_movements WHERE product_id = $1)`, [rows[0].id]);
    }
  }

  let made = 0;
  for (const [suffix, who, status, daysAgo, lines] of TEST_ORDERS) {
    const number = `${prefix}-${suffix}`;
    const exists = await client.query('SELECT 1 FROM orders WHERE order_number = $1', [number]);
    if (exists.rows.length) continue;
    const email = `${who.toLowerCase()}@wnt-test.example`;
    let customer = await client.query('SELECT id FROM customers WHERE email = $1', [email]);
    if (!customer.rows.length) {
      customer = await client.query(
        "INSERT INTO customers (full_name, email, phone, status) VALUES ($1, $2, '09170000000', 'Active') RETURNING id",
        [`Test Customer ${who}`, email]);
    }
    const items = lines.map(([sku, quantity]) => {
      const p = TEST_PRODUCTS.find((x) => x.sku === sku);
      return { productId: ids[sku], quantity, price: p.price, cost: p.cost };
    });
    const order = await createOrder(client, {
      orderNumber: number, customerId: customer.rows[0].id, source: 'staff', orderType: 'Custom', status,
      expectedDelivery: null, paymentMethod: 'Cash', paymentType: 'Full Payment', accountName: `Test Customer ${who}`,
      staffId, items, shipTo: { address: '1 Test St, Barangay Test, Makati, Metro Manila, 1200' }, note: 'Test data',
    });
    const when = `now() - make_interval(days => ${Number(daysAgo)})`;
    await client.query(
      `UPDATE orders SET placed_at = ${when}, created_at = ${when},
              received_at = CASE WHEN status IN ('Order Received', 'Completed') THEN ${when} END,
              archived_at = CASE WHEN status IN ('Completed', 'Cancelled') THEN ${when} END
       WHERE id = $1`, [order.id]);
    await client.query(`UPDATE order_status_history SET created_at = ${when} WHERE order_id = $1`, [order.id]);
    if (hasStockDeducted(status)) {
      for (const it of items) {
        await moveStock(client, { productId: it.productId, type: 'order', change: -it.quantity, reason: 'Order packed', orderId: order.id, staffId });
      }
      await client.query(`UPDATE stock_movements SET created_at = ${when} WHERE order_id = $1`, [order.id]);
    }
    if (PAID.includes(status)) {
      const total = items.reduce((n, it) => n + it.price * it.quantity, 0);
      const inv = await client.query(
        `INSERT INTO invoices (invoice_number, order_id, type, status, amount_due, created_at)
         VALUES ($1, $2, 'FULL', 'PAID', $3, ${when}) RETURNING id`, [`${number}-INV`, order.id, total]);
      await client.query(
        `INSERT INTO payments (invoice_id, amount, method, notes, paid_at) VALUES ($1, $2, 'Cash', 'Test data', ${when})`,
        [inv.rows[0].id, total]);
    }
    made += 1;
  }
  return { orders_inserted: made, products_used: TEST_PRODUCTS.length };
}

async function clearTestData(client, prefix = 'TEST-') {
  const like = `${prefix}%`;
  await client.query(`DELETE FROM payments WHERE invoice_id IN (SELECT i.id FROM invoices i JOIN orders o ON o.id = i.order_id WHERE o.order_number LIKE $1)`, [like]);
  await client.query('DELETE FROM invoices WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE $1)', [like]);
  await client.query('DELETE FROM stock_movements WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE $1)', [like]);
  await client.query('DELETE FROM orders WHERE order_number LIKE $1', [like]);
  // Test products and customers go once no order uses them any more.
  await client.query(`DELETE FROM stock_movements WHERE product_id IN (SELECT id FROM products p WHERE p.sku LIKE 'TEST-%'
                        AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.product_id = p.id))`);
  await client.query(`DELETE FROM products p WHERE p.sku LIKE 'TEST-%' AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.product_id = p.id)`);
  await client.query(`DELETE FROM customers c WHERE c.email LIKE '%@wnt-test.example' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id)`);
}

module.exports = { insertTestData, clearTestData, TEST_PRODUCTS };
