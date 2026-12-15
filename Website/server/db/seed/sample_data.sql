-- Made-up sample data for testing. No real customers, suppliers or orders.
-- Photos are added later through the app (they upload to Cloudinary).

INSERT INTO suppliers (company_name, contact_person, email, mobile, street, barangay, city, province, postal_code, scope, size, lead_time_days, description) VALUES
  ('Sample Paper & Boxes Co.', 'Ana Santos',   'orders@sample-boxes.test',  '09170000001', '12 Sample St.', 'San Antonio', 'Pasig',       'Metro Manila', '1605', 'Local',    'Small',  5, 'Gift boxes, tissue, ribbons'),
  ('Sample Coffee Roasters',   'Ben Cruz',     'hello@sample-coffee.test',  '09170000002', '8 Bean Ave.',   'Poblacion',   'Makati',      'Metro Manila', '1210', 'Local',    'Small',  3, 'Coffee beans and drip bags'),
  ('Sample Home Goods',        'Carla Reyes',  'sales@sample-home.test',    '09170000003', '45 Craft Rd.',  'Lahug',       'Cebu City',   'Cebu',         '6000', 'National', 'Medium', 7, 'Candles, mugs, linen');

INSERT INTO products (sku, barcode, name, description, category_id, supplier_id, uom, cost_price, selling_price, reorder_level, stock_on_hand, is_expirable, expires_on)
SELECT v.sku, v.barcode, v.name, v.description, c.id, s.id, v.uom, v.cost, v.price, v.reorder, v.stock, v.expirable, v.expires::date
FROM (VALUES
  ('PKG-001', '4800000000011', 'Kraft Gift Box (Medium)',   'Rigid kraft box with lid, 25 x 20 x 10 cm', 'packaging',            'Sample Paper & Boxes Co.', 'Piece',   45.00,  90.00, 20, 120, false, NULL,         true),
  ('PKG-002', '4800000000028', 'Satin Ribbon (Ivory)',      '1 inch satin ribbon, 10 m roll',            'packaging',            'Sample Paper & Boxes Co.', 'Roll',   35.00,  70.00, 10,  40, false, NULL,         true),
  ('BEV-001', '4800000000035', 'Single-Origin Drip Coffee', 'Box of 5 drip bags, medium roast',          'beverages',            'Sample Coffee Roasters',   'Box',    95.00, 180.00, 15,  60, true,  '2027-06-30', true),
  ('BEV-002', '4800000000042', 'Calamansi Honey Tea',       'Loose-leaf tea, 50 g pouch',                'beverages',            'Sample Coffee Roasters',   'Bag',    70.00, 140.00, 10,   8, true,  '2027-03-31', true),
  ('FOOD-001','4800000000059', 'Dark Chocolate Bar',        '70% cacao, 80 g',                           'food',                 NULL,                       'Piece',   60.00, 120.00, 25,  50, true,  '2027-02-28', true),
  ('KIT-001', '4800000000066', 'Ceramic Mug (Speckled)',    '350 ml handmade mug',                       'kitchenware',          'Sample Home Goods',        'Piece',  150.00, 320.00,  8,  24, false, NULL,         true),
  ('DEC-001', '4800000000073', 'Soy Candle (Lavender)',     '180 g soy wax candle in tin',               'home-decor',           'Sample Home Goods',        'Piece',  110.00, 250.00, 10,   0, false, NULL,         true),
  ('FAB-001', '4800000000080', 'Linen Hand Towel',          'Stonewashed linen, 40 x 60 cm',             'clothing-accessories', 'Sample Home Goods',        'Piece',  130.00, 280.00,  6,  15, false, NULL,         false),
  ('CUS-001', NULL,            'Personalized Name Tag',     'Laser-engraved wooden tag',                 'customization',        NULL,                       'Piece',   25.00,  60.00, 30, 100, false, NULL,         true)
) AS v(sku, barcode, name, description, category_slug, supplier_name, uom, cost, price, reorder, stock, expirable, expires, shop)
JOIN categories c ON c.slug = v.category_slug
LEFT JOIN suppliers s ON s.company_name = v.supplier_name;

-- Listed in the online boutique, under their own category (all but the linen towel).
INSERT INTO shop_listings (category_id, product_id)
SELECT category_id, id FROM products WHERE sku <> 'FAB-001';

-- Opening stock recorded as movements so the ledger matches stock_on_hand.
INSERT INTO stock_movements (product_id, type, quantity_change, reason)
SELECT id, 'in', stock_on_hand, 'Opening stock (sample data)' FROM products WHERE stock_on_hand > 0;

INSERT INTO bundles (title, category, description) VALUES
  ('Morning Ritual Box', 'corporate', 'Coffee, a speckled mug and dark chocolate in a kraft box'),
  ('Calm & Cozy Box',    'wedding',   'Lavender candle, honey tea and a linen towel, tied with ivory ribbon');

INSERT INTO bundle_items (bundle_id, product_id, quantity)
SELECT b.id, p.id, v.qty
FROM (VALUES
  ('Morning Ritual Box', 'PKG-001', 1), ('Morning Ritual Box', 'BEV-001', 1), ('Morning Ritual Box', 'KIT-001', 1), ('Morning Ritual Box', 'FOOD-001', 1),
  ('Calm & Cozy Box',    'PKG-001', 1), ('Calm & Cozy Box',    'PKG-002', 1), ('Calm & Cozy Box',    'DEC-001', 1), ('Calm & Cozy Box',    'BEV-002', 1), ('Calm & Cozy Box', 'FAB-001', 1)
) AS v(title, sku, qty)
JOIN bundles b ON b.title = v.title
JOIN products p ON p.sku = v.sku;

INSERT INTO customers (full_name, email, phone, status) VALUES
  ('Sample Customer One', 'customer.one@example.test', '09180000001', 'Active'),
  ('Sample Customer Two', 'customer.two@example.test', '09180000002', 'Active');

INSERT INTO customer_addresses (customer_id, label, street, barangay, city, province, postal_code, is_default)
SELECT id, 'Home', '1 Sample Lane', 'Kapitolyo', 'Pasig', 'Metro Manila', '1603', true FROM customers;
