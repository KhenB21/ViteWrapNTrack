// Read-only "old shapes" built from the new normalized tables.
//
// The web app still expects the field names of the old database (sku, quantity,
// unit_price, order_id = order number, total_cost ...). Instead of storing those
// copies again, each shape below is a sub-query over the new tables, so routes
// and reports can keep the same answers:
//
//   SELECT ... FROM ${L.inventoryItems} i WHERE i.is_active
//
// Nothing here writes data. Writers use the real tables (products, orders ...).

// Old inventory_items row (one per product).
const inventoryItems = `(
  SELECT p.id,
         p.sku,
         p.sku                           AS product_id,
         p.name,
         p.name                          AS product_name,
         p.description,
         c.name                          AS category,
         p.category_id,
         p.stock_on_hand                 AS quantity,
         p.selling_price                 AS unit_price,
         p.cost_price,
         p.updated_at                    AS last_updated,
         p.uom,
         p.uom                           AS unit,
         p.units_per_uom                 AS conversion_qty,
         p.is_expirable                  AS expirable,
         p.expires_on                    AS expiration,
         p.supplier_id,
         COALESCE(p.barcode, p.sku)      AS barcode_value,
         p.sku                           AS qr_value,
         p.reorder_level,
         EXISTS (SELECT 1 FROM shop_listings sl WHERE sl.product_id = p.id) AS shown_in_shop,
         p.image_url,
         p.image_public_id,
         NULL::text                      AS image_data,
         (p.archived_at IS NULL)         AS is_active,
         p.archived_at,
         p.created_at,
         p.updated_at,
         CASE WHEN p.stock_on_hand <= 0 THEN 'Out of Stock'
              WHEN p.stock_on_hand <= p.reorder_level THEN 'Low Stock'
              ELSE 'In Stock' END        AS stock_status,
         s.company_name                  AS supplier_name,
         COALESCE(s.mobile, s.telephone) AS supplier_phone,
         NULL::text                      AS supplier_website,
         s.lead_time_days
  FROM products p
  JOIN categories c ON c.id = p.category_id
  LEFT JOIN suppliers s ON s.id = p.supplier_id
)`;

// Money per order: items, invoices and payments (cancelled invoices ignored).
const orderMoney = `(
  SELECT o.id AS order_id,
         ot.total_amount,
         ot.total_cost,
         ot.estimated_profit,
         ot.item_count,
         COALESCE(inv.billed, 0)  AS billed,
         COALESCE(inv.paid, 0)    AS paid,
         inv.has_down_payment,
         inv.last_method
  FROM orders o
  JOIN order_totals ot ON ot.order_id = o.id
  LEFT JOIN LATERAL (
    SELECT SUM(ib.amount_total) AS billed,
           SUM(ib.amount_paid)  AS paid,
           bool_or(i.type = 'DOWN_PAYMENT') AS has_down_payment,
           (SELECT p.method FROM payments p JOIN invoices i2 ON i2.id = p.invoice_id
             WHERE i2.order_id = o.id ORDER BY p.paid_at DESC LIMIT 1) AS last_method
    FROM invoices i
    JOIN invoice_balances ib ON ib.invoice_id = i.id
    WHERE i.order_id = o.id AND i.status <> 'CANCELLED'
  ) inv ON true
)`;

// Old orders / all_orders row. order_id is the order NUMBER (text), as before;
// order_db_id is the new numeric key.
const orders = `(
  SELECT o.id                                         AS order_db_id,
         o.order_number                               AS order_id,
         cu.full_name                                 AS name,
         cu.full_name                                 AS customer_name,
         COALESCE(d.recipient_name, cu.full_name)     AS shipped_to,
         (o.placed_at AT TIME ZONE 'Asia/Manila')::date AS order_date,
         o.expected_delivery_on                       AS expected_delivery,
         o.status,
         CONCAT_WS(', ', d.street, d.barangay, d.city, d.province, d.postal_code) AS shipping_address,
         m.total_amount                               AS total_cost,
         COALESCE(o.payment_type, CASE WHEN m.has_down_payment THEN 'Down Payment' ELSE 'Full Payment' END) AS payment_type,
         COALESCE(o.payment_method, m.last_method)    AS payment_method,
         o.account_name,
         o.special_instructions                       AS remarks,
         cu.telephone,
         cu.phone                                     AS cellphone,
         cu.email                                     AS email_address,
         o.customer_id,
         o.number_of_boxes                            AS order_quantity,
         m.item_count,
         m.estimated_profit                           AS total_profit_estimation,
         CASE WHEN m.paid <= 0 THEN 'Unpaid'
              WHEN m.paid >= m.total_amount THEN 'Fully Paid'
              ELSE 'Pending' END                      AS payment_status,
         m.paid                                       AS total_verified_payments,
         GREATEST(m.total_amount - m.paid, 0)::numeric(12,2) AS remaining_balance,
         o.placed_at                                  AS order_placed_at,
         (SELECT MIN(h.created_at) FROM order_status_history h WHERE h.order_id = o.id AND h.to_status = 'Order Paid')        AS order_paid_at,
         (SELECT MIN(h.created_at) FROM order_status_history h WHERE h.order_id = o.id AND h.to_status = 'Order Shipped Out') AS order_shipped_at,
         o.received_at                                AS order_received_at,
         lh.staff_id                                  AS status_updated_by,
         lh.created_at                                AS status_updated_at,
         d.status                                     AS delivery_status,
         dm.name                                      AS delivery_method,
         d.delivery_mode_id,
         dm.type                                      AS delivery_type,
         d.courier_name,
         d.tracking_number,
         d.tracking_url                               AS tracking_link,
         (d.tracking_url IS NOT NULL)                 AS tracking_link_available,
         NULL::text                                   AS tracking_unavailable_message,
         (SELECT MIN(e.created_at) FROM delivery_events e WHERE e.delivery_id = d.id AND e.status = 'Sent / Shipped') AS sent_at,
         (SELECT MIN(e.created_at) FROM delivery_events e WHERE e.delivery_id = d.id AND e.status = 'Picked Up')      AS picked_up_at,
         d.delivered_at,
         (SELECT e.remarks FROM delivery_events e WHERE e.delivery_id = d.id ORDER BY e.created_at DESC LIMIT 1)      AS delivery_remarks,
         (SELECT e.proof_url FROM delivery_events e WHERE e.delivery_id = d.id AND e.proof_url IS NOT NULL ORDER BY e.created_at DESC LIMIT 1) AS proof_image_url,
         d.updated_at                                 AS delivery_updated_at,
         o.order_type,
         o.source,
         o.bundle_id,
         o.number_of_boxes,
         o.event_date,
         o.personalized_letter,
         o.special_instructions,
         o.styling,
         o.staff_id,
         (o.archived_at IS NOT NULL)                  AS is_archived,
         o.archived_at,
         o.created_at,
         o.updated_at
  FROM orders o
  JOIN customers cu ON cu.id = o.customer_id
  JOIN ${orderMoney} m ON m.order_id = o.id
  LEFT JOIN deliveries d ON d.order_id = o.id
  LEFT JOIN delivery_modes dm ON dm.id = d.delivery_mode_id
  LEFT JOIN LATERAL (
    SELECT h.staff_id, h.created_at FROM order_status_history h
    WHERE h.order_id = o.id ORDER BY h.created_at DESC LIMIT 1
  ) lh ON true
)`;

// Old order_products / all_order_products row.
const orderProducts = `(
  SELECT o.order_number            AS order_id,
         oi.order_id               AS order_db_id,
         p.sku,
         oi.product_id,
         oi.quantity,
         oi.unit_price,
         oi.unit_cost              AS cost_price,
         (o.archived_at IS NOT NULL) AS is_archived
  FROM order_items oi
  JOIN orders o ON o.id = oi.order_id
  JOIN products p ON p.id = oi.product_id
)`;

// Old customer_details row.
const customerDetails = `(
  SELECT cu.id                AS customer_id,
         cu.id                AS user_id,
         cu.full_name         AS name,
         split_part(cu.full_name, ' ', 1) AS first_name,
         NULLIF(regexp_replace(cu.full_name, '^\\S+\\s*', ''), '') AS last_name,
         cu.email             AS email_address,
         cu.email,
         cu.phone             AS phone_number,
         cu.phone,
         cu.telephone,
         cu.phone             AS cellphone,
         lower(cu.status)     AS status,
         cu.username,
         (cu.auth_user_id IS NOT NULL) AS has_account,
         (cu.email_verified_at IS NOT NULL) AS is_verified,
         cu.avatar_url,
         CONCAT_WS(', ', a.street, CASE WHEN a.barangay IS NOT NULL THEN 'Barangay ' || a.barangay END,
                   a.city, a.province, a.postal_code) AS address,
         a.street, a.barangay, a.city, a.province, a.postal_code,
         cu.archived_at,
         cu.created_at,
         cu.updated_at
  FROM customers cu
  LEFT JOIN customer_addresses a ON a.customer_id = cu.id AND a.is_default
)`;

// Old users row (staff accounts).
const users = `(
  SELECT s.id::int             AS user_id,
         s.id::int             AS id,
         s.username,
         s.username            AS name,
         s.first_name,
         s.last_name,
         s.email,
         s.phone,
         s.department,
         s.address,
         s.notes,
         r.code                AS role,
         r.name                AS role_name,
         s.avatar_url,
         NULL::text            AS profile_picture_data,
         s.is_active,
         s.last_login_at,
         s.archived_at         AS deleted_at,
         s.created_at,
         s.updated_at
  FROM staff s
  JOIN roles r ON r.id = s.role_id
)`;

module.exports = { inventoryItems, orderMoney, orders, allOrders: orders, orderProducts, allOrderProducts: orderProducts, customerDetails, users };
