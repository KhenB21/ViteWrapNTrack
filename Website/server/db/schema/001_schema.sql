-- Wrap N' Track: normalized schema for the new ViteWrapNTrack Supabase database.
-- Design: https://claude.ai/artifact/K83BQqqWA5DsLXDJ6G7mkb
-- Rules: one fact in one place; totals, profit and balances are views; photos are
-- Cloudinary links only; archived rows keep archived_at instead of being copied.
-- Passwords live in Supabase Auth (auth.users); our tables only link to it.

-- updated_at helper --------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ===========================================================================
-- People and access
-- ===========================================================================
CREATE TABLE roles (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  name        text NOT NULL
);

CREATE TABLE permissions (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  description text NOT NULL
);

CREATE TABLE role_permissions (
  role_id       bigint NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id bigint NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE staff (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  auth_user_id      uuid UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL,
  role_id           bigint NOT NULL REFERENCES roles(id),
  first_name        text NOT NULL,
  last_name         text NOT NULL,
  username          text NOT NULL,
  email             text NOT NULL,
  phone             text,
  department        text,
  address           text,
  notes             text,
  avatar_url        text,
  avatar_public_id  text,
  is_active         boolean NOT NULL DEFAULT true,
  last_login_at     timestamptz,
  archived_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX staff_username_key ON staff (lower(username));
CREATE UNIQUE INDEX staff_email_key ON staff (lower(email));

CREATE TABLE customers (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  auth_user_id      uuid UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL, -- empty = no online account
  full_name         text NOT NULL,
  email             text,
  phone             text,
  telephone         text,
  status            text NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Inactive')),
  avatar_url        text,
  avatar_public_id  text,
  archived_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX customers_email_key ON customers (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE customer_addresses (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id    bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  label          text,
  street         text NOT NULL,
  barangay       text,
  city           text NOT NULL,
  province       text,
  postal_code    text,
  drop_off_notes text,
  is_default     boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX customer_addresses_one_default ON customer_addresses (customer_id) WHERE is_default;

-- Codes the app sends itself (order confirmation). Sign-up, email verification
-- and password reset codes are handled by Supabase Auth.
CREATE TABLE otp_codes (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email       text NOT NULL,
  purpose     text NOT NULL CHECK (purpose IN ('order')),
  code_hash   text NOT NULL,
  expires_at  timestamptz NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_codes_email_idx ON otp_codes (lower(email), purpose);

-- ===========================================================================
-- Catalog and stock
-- ===========================================================================
CREATE TABLE categories (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  slug        text NOT NULL UNIQUE,
  sort_order  integer NOT NULL DEFAULT 0
);

CREATE TABLE suppliers (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_name    text NOT NULL,
  contact_person  text,
  email           text,
  mobile          text,
  telephone       text,
  street          text,
  barangay        text,
  city            text,
  province        text,
  postal_code     text,
  scope           text CHECK (scope IN ('Local', 'National', 'International')),
  size            text,
  lead_time_days  integer CHECK (lead_time_days >= 0),
  description     text,
  notes           text,
  archived_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE products (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku              text NOT NULL UNIQUE,
  barcode          text UNIQUE,
  name             text NOT NULL,
  description      text,
  category_id      bigint NOT NULL REFERENCES categories(id),
  supplier_id      bigint REFERENCES suppliers(id) ON DELETE SET NULL,
  uom              text NOT NULL DEFAULT 'pc' CHECK (uom IN ('pc', 'box', 'pack', 'set', 'bottle', 'jar', 'kg', 'g', 'l', 'ml', 'roll', 'm')),
  units_per_uom    integer NOT NULL DEFAULT 1 CHECK (units_per_uom > 0),
  cost_price       numeric(12,2) CHECK (cost_price >= 0),      -- empty = not known yet
  selling_price    numeric(12,2) NOT NULL CHECK (selling_price >= 0),
  reorder_level    integer NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  stock_on_hand    integer NOT NULL DEFAULT 0 CHECK (stock_on_hand >= 0), -- kept in step with stock_movements
  is_expirable     boolean NOT NULL DEFAULT false,
  expires_on       date,
  shown_in_shop    boolean NOT NULL DEFAULT false,
  image_url        text,
  image_public_id  text,
  archived_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_on IS NULL OR is_expirable)
);
CREATE INDEX products_category_idx ON products (category_id);
CREATE INDEX products_supplier_idx ON products (supplier_id);

CREATE TABLE supplier_orders (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code          text NOT NULL UNIQUE,
  supplier_id   bigint NOT NULL REFERENCES suppliers(id),
  status        text NOT NULL DEFAULT 'Waiting' CHECK (status IN ('Waiting', 'Received', 'Cancelled')),
  ordered_on    date NOT NULL DEFAULT current_date,
  expected_on   date,
  received_at   timestamptz,
  remarks       text,
  staff_id      bigint REFERENCES staff(id) ON DELETE SET NULL,
  archived_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE supplier_order_items (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  supplier_order_id  bigint NOT NULL REFERENCES supplier_orders(id) ON DELETE CASCADE,
  product_id         bigint NOT NULL REFERENCES products(id),
  variation          text,
  quantity           integer NOT NULL CHECK (quantity > 0),
  unit_cost          numeric(12,2) CHECK (unit_cost >= 0)
);

-- ===========================================================================
-- Showcase bundles (before orders, which can point to a bundle)
-- ===========================================================================
CREATE TABLE bundles (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title        text NOT NULL,
  category     text NOT NULL CHECK (category IN ('wedding', 'corporate', 'bespoke')),
  description  text,
  is_visible   boolean NOT NULL DEFAULT true,
  staff_id     bigint REFERENCES staff(id) ON DELETE SET NULL,
  archived_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bundle_items (
  bundle_id   bigint NOT NULL REFERENCES bundles(id) ON DELETE CASCADE,
  product_id  bigint NOT NULL REFERENCES products(id),
  quantity    integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (bundle_id, product_id)
);

CREATE TABLE bundle_images (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bundle_id   bigint NOT NULL REFERENCES bundles(id) ON DELETE CASCADE,
  url         text NOT NULL,
  public_id   text NOT NULL,
  is_cover    boolean NOT NULL DEFAULT false,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX bundle_images_one_cover ON bundle_images (bundle_id) WHERE is_cover;

-- ===========================================================================
-- Orders, invoices, payments, deliveries
-- ===========================================================================
CREATE TABLE orders (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_number          text NOT NULL UNIQUE,
  customer_id           bigint NOT NULL REFERENCES customers(id),
  bundle_id             bigint REFERENCES bundles(id) ON DELETE SET NULL,
  source                text NOT NULL CHECK (source IN ('storefront', 'boutique', 'staff')),
  order_type            text,
  status                text NOT NULL DEFAULT 'Order Placed' CHECK (status IN
                          ('Order Placed', 'Order Paid', 'To Be Packed', 'Ready for Delivery',
                           'Order Shipped Out', 'Order Received', 'Completed', 'Cancelled')),
  number_of_boxes       integer NOT NULL DEFAULT 1 CHECK (number_of_boxes > 0),
  event_date            date,
  expected_delivery_on  date,
  personalized_letter   text,
  special_instructions  text,
  styling               text,
  staff_id              bigint REFERENCES staff(id) ON DELETE SET NULL,
  placed_at             timestamptz NOT NULL DEFAULT now(),
  received_at           timestamptz,
  archived_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_customer_idx ON orders (customer_id);
CREATE INDEX orders_status_idx ON orders (status) WHERE archived_at IS NULL;
CREATE INDEX orders_placed_at_idx ON orders (placed_at DESC);

CREATE TABLE order_items (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    bigint NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id  bigint NOT NULL REFERENCES products(id),
  quantity    integer NOT NULL CHECK (quantity > 0),
  unit_price  numeric(12,2) NOT NULL CHECK (unit_price >= 0),  -- price at time of sale
  unit_cost   numeric(12,2) CHECK (unit_cost >= 0)              -- cost at time of sale
);
CREATE INDEX order_items_order_idx ON order_items (order_id);
CREATE INDEX order_items_product_idx ON order_items (product_id);

CREATE TABLE order_status_history (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id     bigint NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status  text,
  to_status    text NOT NULL,
  staff_id     bigint REFERENCES staff(id) ON DELETE SET NULL,
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_status_history_order_idx ON order_status_history (order_id, created_at);

CREATE TABLE cart_items (
  customer_id  bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  product_id   bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity     integer NOT NULL CHECK (quantity > 0),
  added_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, product_id)
);

CREATE TABLE stock_movements (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id         bigint NOT NULL REFERENCES products(id),
  type               text NOT NULL CHECK (type IN ('in', 'out', 'adjust', 'order', 'return')),
  quantity_change    integer NOT NULL CHECK (quantity_change <> 0),
  reason             text NOT NULL,
  order_id           bigint REFERENCES orders(id) ON DELETE SET NULL,
  supplier_order_id  bigint REFERENCES supplier_orders(id) ON DELETE SET NULL,
  staff_id           bigint REFERENCES staff(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_movements_product_idx ON stock_movements (product_id, created_at DESC);

CREATE TABLE invoices (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_number  text NOT NULL UNIQUE,
  order_id        bigint NOT NULL REFERENCES orders(id),
  type            text NOT NULL CHECK (type IN ('DOWN_PAYMENT', 'FULL', 'REMAINING_BALANCE')),
  status          text NOT NULL DEFAULT 'UNPAID' CHECK (status IN ('DRAFT', 'ISSUED', 'UNPAID', 'PAID', 'CANCELLED')),
  amount_due      numeric(12,2) NOT NULL CHECK (amount_due >= 0),
  delivery_fee    numeric(12,2) NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  discount        numeric(12,2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  issued_on       date NOT NULL DEFAULT current_date,
  due_on          date,
  cancelled_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invoices_order_idx ON invoices (order_id);

CREATE TABLE payments (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id     bigint NOT NULL REFERENCES invoices(id),
  amount         numeric(12,2) NOT NULL CHECK (amount > 0),
  method         text NOT NULL CHECK (method IN ('Cash', 'Bank Transfer', 'E-Wallet', 'Other')),
  reference_no   text,
  proof_url      text,
  proof_public_id text,
  notes          text,
  staff_id       bigint REFERENCES staff(id) ON DELETE SET NULL,
  paid_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_invoice_idx ON payments (invoice_id);

CREATE TABLE delivery_modes (
  id                        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name                      text NOT NULL UNIQUE,
  type                      text NOT NULL CHECK (type IN ('COURIER', 'SAME_DAY', 'PICKUP', 'OTHER')),
  requires_tracking_number  boolean NOT NULL DEFAULT false,
  allows_tracking_link      boolean NOT NULL DEFAULT true,
  allows_proof_upload       boolean NOT NULL DEFAULT true
);

CREATE TABLE deliveries (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id          bigint NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  delivery_mode_id  bigint REFERENCES delivery_modes(id),
  courier_name      text,
  tracking_number   text,
  tracking_url      text,
  -- Where this box was actually sent (kept even if the customer edits their address later)
  recipient_name    text NOT NULL,
  recipient_phone   text,
  street            text NOT NULL,
  barangay          text,
  city              text NOT NULL,
  province          text,
  postal_code       text,
  status            text NOT NULL DEFAULT 'Scheduled' CHECK (status IN
                      ('Scheduled', 'Ready for Delivery', 'Awaiting Pick-up', 'Sent / Shipped',
                       'Delivered', 'Picked Up', 'Failed Delivery')),
  delivered_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE delivery_events (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id      bigint NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  status           text NOT NULL,
  remarks          text,
  proof_url        text,
  proof_public_id  text,
  staff_id         bigint REFERENCES staff(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX delivery_events_delivery_idx ON delivery_events (delivery_id, created_at);

-- ===========================================================================
-- Notifications and logs
-- ===========================================================================
CREATE TABLE notifications (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id    bigint NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  type        text NOT NULL,
  title       text NOT NULL,
  message     text NOT NULL,
  priority    text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  link        text,
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_staff_idx ON notifications (staff_id, created_at DESC);

CREATE TABLE notification_settings (
  staff_id          bigint PRIMARY KEY REFERENCES staff(id) ON DELETE CASCADE,
  email_enabled     boolean NOT NULL DEFAULT true,
  sound_enabled     boolean NOT NULL DEFAULT true,
  low_stock_alerts  boolean NOT NULL DEFAULT true,
  order_alerts      boolean NOT NULL DEFAULT true
);

CREATE TABLE activity_logs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_type   text NOT NULL CHECK (actor_type IN ('staff', 'customer', 'system')),
  actor_id     bigint,
  action       text NOT NULL,
  entity_type  text NOT NULL,
  entity_id    text,
  details      jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activity_logs_created_idx ON activity_logs (created_at DESC);

-- updated_at triggers -------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['staff', 'customers', 'customer_addresses', 'suppliers', 'products',
                           'supplier_orders', 'bundles', 'orders', 'invoices', 'deliveries']
  LOOP
    EXECUTE format('CREATE TRIGGER %I_set_updated_at BEFORE UPDATE ON %I
                    FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t, t);
  END LOOP;
END $$;

-- ===========================================================================
-- Calculated values (views): nothing below is stored
-- ===========================================================================
CREATE VIEW order_totals AS
SELECT o.id AS order_id,
       COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2)                AS total_amount,
       COALESCE(SUM(oi.quantity * oi.unit_cost), 0)::numeric(12,2)                 AS total_cost,
       COALESCE(SUM(oi.quantity * (oi.unit_price - oi.unit_cost)), 0)::numeric(12,2) AS estimated_profit,
       CASE WHEN COALESCE(SUM(oi.quantity * oi.unit_price), 0) = 0 THEN 0
            ELSE ROUND(100 * SUM(oi.quantity * (oi.unit_price - oi.unit_cost))
                       / SUM(oi.quantity * oi.unit_price), 2) END                   AS profit_margin_pct,
       COALESCE(SUM(oi.quantity), 0)                                               AS item_count
FROM orders o
LEFT JOIN order_items oi ON oi.order_id = o.id
GROUP BY o.id;

CREATE VIEW invoice_balances AS
SELECT i.id AS invoice_id,
       (i.amount_due + i.delivery_fee - i.discount)::numeric(12,2)                   AS amount_total,
       COALESCE(SUM(p.amount), 0)::numeric(12,2)                                      AS amount_paid,
       GREATEST(i.amount_due + i.delivery_fee - i.discount - COALESCE(SUM(p.amount), 0), 0)::numeric(12,2)
                                                                                      AS balance
FROM invoices i
LEFT JOIN payments p ON p.invoice_id = i.id
GROUP BY i.id;

CREATE VIEW daily_sales AS
SELECT (o.placed_at AT TIME ZONE 'Asia/Manila')::date AS sale_date,
       COUNT(DISTINCT o.id)                             AS orders,
       SUM(oi.quantity)                                 AS units,
       SUM(oi.quantity * oi.unit_price)::numeric(12,2)  AS revenue,
       SUM(oi.quantity * (oi.unit_price - oi.unit_cost))::numeric(12,2) AS profit
FROM orders o
JOIN order_items oi ON oi.order_id = o.id
WHERE o.status <> 'Cancelled'
GROUP BY 1;

CREATE VIEW product_stock_status AS
SELECT p.id AS product_id,
       p.stock_on_hand,
       p.reorder_level,
       CASE WHEN p.stock_on_hand = 0 THEN 'Out of Stock'
            WHEN p.stock_on_hand <= p.reorder_level THEN 'Reorder Recommended'
            ELSE 'Healthy' END AS stock_status,
       (p.stock_on_hand * COALESCE(p.cost_price, 0))::numeric(12,2) AS stock_value
FROM products p
WHERE p.archived_at IS NULL;
