-- What the customer chose when ordering (invoices and payments record what actually happened).
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS payment_method text,   -- e.g. Bank Transfer, GCash
  ADD COLUMN IF NOT EXISTS payment_type   text,   -- e.g. Full Payment, Down Payment
  ADD COLUMN IF NOT EXISTS account_name   text;   -- name on the paying account

-- 'Pending' is still used by the web app for staff-made orders.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN
  ('Pending', 'Order Placed', 'Order Paid', 'To Be Packed', 'Ready for Delivery',
   'Order Shipped Out', 'Order Received', 'Completed', 'Cancelled'));

-- Every order gets its delivery row (ship-to snapshot) when it is placed; it waits as 'Pending'
-- until the order is Ready for Delivery.
ALTER TABLE deliveries DROP CONSTRAINT IF EXISTS deliveries_status_check;
ALTER TABLE deliveries ADD CONSTRAINT deliveries_status_check CHECK (status IN
  ('Pending', 'Scheduled', 'Ready for Delivery', 'Awaiting Pick-up', 'Sent / Shipped',
   'Delivered', 'Picked Up', 'Failed Delivery', 'Cancelled'));
ALTER TABLE deliveries ALTER COLUMN status SET DEFAULT 'Pending';
ALTER TABLE deliveries ALTER COLUMN city DROP NOT NULL;   -- old one-line addresses may not name a city

-- Which bank or e-wallet was used (method stays one of Cash / Bank Transfer / E-Wallet / Other).
ALTER TABLE payments ADD COLUMN IF NOT EXISTS provider text;
