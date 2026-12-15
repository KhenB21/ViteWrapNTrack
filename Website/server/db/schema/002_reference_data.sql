-- Reference data every environment needs: roles, permissions, categories, delivery modes.
-- Role access follows the Sidebar rules in the system context.

INSERT INTO roles (code, name) VALUES
  ('admin',              'Admin'),
  ('sales_manager',      'Sales Manager'),
  ('business_developer', 'Business Developer'),
  ('assistant_sales',    'Assistant Sales'),
  ('creatives',          'Creatives'),
  ('packer',             'Packer');
-- social_media_manager is added later as one more row.

INSERT INTO permissions (code, description) VALUES
  ('dashboard.view',         'Open the dashboard'),
  ('inventory.view',         'See inventory and product details'),
  ('inventory.edit',         'Add, edit and archive products'),
  ('stock.adjust',           'Stock in and stock out'),
  ('archived_products.view', 'See and restore archived products'),
  ('orders.view',            'See orders'),
  ('orders.edit',            'Add and update orders'),
  ('order_history.view',     'See order history and archived orders'),
  ('invoices.view',          'See invoices'),
  ('invoices.edit',          'Create invoices and record payments'),
  ('deliveries.view',        'See delivery tracking'),
  ('deliveries.edit',        'Update deliveries and upload proof'),
  ('reports.view',           'Open sales, inventory and business reports'),
  ('customers.view',         'See customers'),
  ('customers.edit',         'Add, edit and delete customers'),
  ('suppliers.view',         'See suppliers'),
  ('suppliers.edit',         'Manage suppliers and supplier orders'),
  ('accounts.manage',        'Manage staff accounts and roles'),
  ('showcase.view',          'See the showcase gallery'),
  ('showcase.edit',          'Manage showcase bundles');

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM (VALUES
  -- Admin: everything
  ('admin', '*'),
  -- Sales Manager: everything except account management
  ('sales_manager', 'dashboard.view'), ('sales_manager', 'inventory.view'), ('sales_manager', 'inventory.edit'),
  ('sales_manager', 'archived_products.view'), ('sales_manager', 'orders.view'), ('sales_manager', 'orders.edit'),
  ('sales_manager', 'order_history.view'), ('sales_manager', 'invoices.view'), ('sales_manager', 'invoices.edit'),
  ('sales_manager', 'deliveries.view'), ('sales_manager', 'deliveries.edit'), ('sales_manager', 'reports.view'),
  ('sales_manager', 'customers.view'), ('sales_manager', 'customers.edit'), ('sales_manager', 'suppliers.view'),
  ('sales_manager', 'suppliers.edit'), ('sales_manager', 'showcase.view'), ('sales_manager', 'showcase.edit'),
  -- Business Developer: Dashboard, Orders, Reports, Customers, Order History
  ('business_developer', 'dashboard.view'), ('business_developer', 'orders.view'), ('business_developer', 'orders.edit'),
  ('business_developer', 'reports.view'), ('business_developer', 'customers.view'), ('business_developer', 'customers.edit'),
  ('business_developer', 'order_history.view'),
  -- Assistant Sales: Dashboard, Inventory, Orders, Reports, Customers
  ('assistant_sales', 'dashboard.view'), ('assistant_sales', 'inventory.view'), ('assistant_sales', 'inventory.edit'),
  ('assistant_sales', 'orders.view'), ('assistant_sales', 'orders.edit'), ('assistant_sales', 'reports.view'),
  ('assistant_sales', 'customers.view'), ('assistant_sales', 'customers.edit'),
  -- Creatives: read-only inventory, showcase gallery
  ('creatives', 'inventory.view'), ('creatives', 'showcase.view'), ('creatives', 'showcase.edit'),
  -- Packer: inventory and orders, read-only
  ('packer', 'inventory.view'), ('packer', 'orders.view')
) AS v(role_code, permission_code)
JOIN roles r ON r.code = v.role_code
JOIN permissions p ON p.code = v.permission_code OR v.permission_code = '*';
-- Stock in / stock out stays admin-only (constants/stockReasons.js), which '*' covers.

INSERT INTO categories (name, slug, sort_order) VALUES
  ('Packaging',               'packaging',              1),
  ('Beverages',               'beverages',              2),
  ('Food',                    'food',                   3),
  ('Kitchenware',             'kitchenware',            4),
  ('Home Decor',              'home-decor',             5),
  ('Face & Body',             'face-body',              6),
  ('Clothing & Accessories',  'clothing-accessories',   7),
  ('Customization',           'customization',          8),
  ('Others',                  'others',                 9);

INSERT INTO delivery_modes (name, type, requires_tracking_number, allows_tracking_link, allows_proof_upload) VALUES
  ('LBC',              'COURIER',  true,  true,  true),
  ('J&T Express',      'COURIER',  true,  true,  true),
  ('Lalamove',         'SAME_DAY', false, true,  true),
  ('GrabExpress',      'SAME_DAY', false, true,  true),
  ('Ninja Van',        'COURIER',  true,  true,  true),
  ('Flash Express',    'COURIER',  true,  true,  true),
  ('GoGo Xpress',      'COURIER',  true,  true,  true),
  ('JRS Express',      'COURIER',  true,  true,  true),
  ('2GO Express',      'COURIER',  true,  true,  true),
  ('DHL',              'COURIER',  true,  true,  true),
  ('FedEx',            'COURIER',  true,  true,  true),
  ('Transportify',     'SAME_DAY', false, true,  true),
  ('Customer Pick-up', 'PICKUP',   false, false, true),
  ('Other / Manual',   'OTHER',    false, true,  true);
