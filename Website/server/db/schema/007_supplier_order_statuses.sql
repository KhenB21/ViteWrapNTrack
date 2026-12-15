-- Supplier delivery statuses offered by the web app.
ALTER TABLE supplier_orders DROP CONSTRAINT IF EXISTS supplier_orders_status_check;
ALTER TABLE supplier_orders ADD CONSTRAINT supplier_orders_status_check
  CHECK (status IN ('Waiting', 'Pending', 'Ordered', 'In Transit', 'Received', 'Cancelled'));
