const pool = require('../config/db');

class NotificationService {
  // Create a new notification, or refresh an existing one of the same
  // user/type/category within the dedupe window instead of stacking a new row.
  // Alert titles embed a live count (e.g. "13 Products"), so matching on the
  // exact title let every count change past the old dedupe check and spam
  // near-duplicate alerts (see NOTIFICATIONS UI bug report).
  static async createNotification(notificationData) {
    const {
      userId,
      title,
      message,
      type,
      priority = 'normal',
      category = null,
      metadata = {},
      audience = 'staff',
    } = notificationData;

    // Only staff have a notification bell; customers see order changes on their order pages.
    if (audience !== 'staff' || !userId) return null;

    try {
      const existing = await pool.query(`
        SELECT id FROM notifications
        WHERE staff_id = $1 AND type = $2 AND category IS NOT DISTINCT FROM $3
          AND read_at IS NULL AND created_at > NOW() - INTERVAL '2 hours'
        ORDER BY created_at DESC LIMIT 1
      `, [userId, type, category]);

      if (existing.rows.length > 0) {
        const result = await pool.query(`
          UPDATE notifications SET title = $1, message = $2, priority = $3, metadata = $4, created_at = NOW()
          WHERE id = $5 RETURNING id, staff_id AS user_id, type, title, message, priority, category, metadata, link, (read_at IS NOT NULL) AS is_read, read_at, created_at
        `, [title, message, priority, JSON.stringify(metadata), existing.rows[0].id]);
        return result.rows[0];
      }

      const result = await pool.query(`
        INSERT INTO notifications (staff_id, title, message, type, priority, category, metadata)
        SELECT id, $2, $3, $4, $5, $6, $7 FROM staff WHERE id = $1
        RETURNING id, staff_id AS user_id, type, title, message, priority, category, metadata, link, (read_at IS NOT NULL) AS is_read, read_at, created_at
      `, [userId, title, message, type, priority, category, JSON.stringify(metadata)]);
      return result.rows[0] || null;
    } catch (error) {
      console.error('Error creating notification:', error);
      throw error;
    }
  }

  // Same notification for every active staff member.
  static async createBulkNotification(notificationData) {
    try {
      const staff = await pool.query('SELECT id FROM staff WHERE is_active AND archived_at IS NULL');
      const notifications = [];
      for (const member of staff.rows) {
        const notification = await this.createNotification({ ...notificationData, userId: member.id });
        if (notification) notifications.push(notification);
      }
      return notifications;
    } catch (error) {
      console.error('Error creating bulk notifications:', error);
      throw error;
    }
  }

  // A customer asked for more of a product than is in stock (cart or order).
  // Tell every employee so they can restock or contact the customer; the
  // customer is only told "our team has been notified", never the number.
  // One notification per product: repeat attempts within 2 hours refresh it
  // instead of stacking up (createNotification dedupes on type + category).
  // Never throws — it must not fail the customer's request.
  static async notifyOverStock({ customerId, customerName, sku, productName, requested, inStock, context = 'cart' }) {
    try {
      let name = customerName;
      if (!name && customerId) {
        const r = await pool.query('SELECT full_name AS name FROM customers WHERE id = $1', [customerId]);
        name = r.rows[0]?.name;
      }
      const who = name || 'A customer';
      const action = context === 'order' ? 'ordered' : 'tried to order';
      return await this.createBulkNotification({
        title: `Order request above stock: ${productName}`.slice(0, 255),
        message: `${who} ${action} ${requested} × "${productName}" (${sku}), but only ${inStock} are in stock.`,
        type: 'stock_alert',
        priority: 'urgent',
        category: `over_stock:${sku}`.slice(0, 50),
        metadata: {
          sku,
          name: productName,
          requested_quantity: requested,
          stock_quantity: inStock,
          customer_id: customerId || null,
          customer_name: name || null,
          context,
        },
      });
    } catch (error) {
      console.error('Error creating over-stock notification:', error);
      return [];
    }
  }

  static async getUserNotifications(userId, limit = 50, offset = 0) {
    const result = await pool.query(`
      SELECT id, staff_id AS user_id, type, title, message, priority, category, metadata, link, (read_at IS NOT NULL) AS is_read, read_at, created_at FROM notifications WHERE staff_id = $1
      ORDER BY created_at DESC LIMIT $2 OFFSET $3
    `, [userId, Number(limit) || 50, Number(offset) || 0]);
    return result.rows;
  }

  static async getUnreadCount(userId) {
    const result = await pool.query('SELECT COUNT(*) AS count FROM notifications WHERE staff_id = $1 AND read_at IS NULL', [userId]);
    return Number(result.rows[0].count);
  }

  static async markAsRead(notificationId, userId) {
    const result = await pool.query(`
      UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE id = $1 AND staff_id = $2 RETURNING id, staff_id AS user_id, type, title, message, priority, category, metadata, link, (read_at IS NOT NULL) AS is_read, read_at, created_at
    `, [notificationId, userId]);
    return result.rows[0];
  }

  static async markAllAsRead(userId) {
    const result = await pool.query('UPDATE notifications SET read_at = NOW() WHERE staff_id = $1 AND read_at IS NULL', [userId]);
    return { count: result.rowCount, updated: result.rowCount };
  }

  // Removes read notifications older than the given number of days.
  static async deleteOldNotifications(daysOld = 30) {
    const result = await pool.query(
      "DELETE FROM notifications WHERE read_at IS NOT NULL AND created_at < NOW() - make_interval(days => $1)", [Number(daysOld) || 30]);
    return result.rowCount;
  }

  // Keeps the newest of identical unread alerts (same person, type, group and title).
  static async cleanupDuplicateNotifications() {
    const result = await pool.query(`
      DELETE FROM notifications n USING notifications newer
      WHERE n.staff_id = newer.staff_id AND n.type = newer.type AND n.title = newer.title
        AND n.category IS NOT DISTINCT FROM newer.category
        AND n.read_at IS NULL AND newer.read_at IS NULL
        AND (n.created_at, n.id) < (newer.created_at, newer.id)`);
    return result.rowCount;
  }

  // Check stock levels and create alerts
  static async checkStockLevels() {
    try {
      // Get products with stock below 100
      const result = await pool.query(`
        SELECT p.sku, p.name, p.stock_on_hand AS quantity, s.company_name AS supplier_name
        FROM products p
        LEFT JOIN suppliers s ON s.id = p.supplier_id
        WHERE p.stock_on_hand < 100 AND p.archived_at IS NULL
      `);

      if (result.rows.length > 0) {
        // Create a single notification for all low stock products to avoid spam
        const productList = result.rows.map(p => `${p.name} (${p.sku}): ${p.quantity} units`).join(', ');

        // Use a more specific title to prevent duplicates
        const title = `⚠️ Low Stock Alert - ${result.rows.length} Products`;

        await this.createBulkNotification({
          title: title,
          message: `${result.rows.length} product(s) are below 100 units: ${productList}`,
          type: 'stock_alert',
          priority: 'urgent',
          category: 'low_stock',
          metadata: {
            product_count: result.rows.length,
            products: result.rows.map(p => ({
              sku: p.sku,
              name: p.name,
              quantity: p.quantity,
              supplier_name: p.supplier_name
            }))
          }
        });
      }

      return result.rows;
    } catch (error) {
      console.error('Error checking stock levels:', error);
      throw error;
    }
  }

  // Check expiration dates and create alerts
  static async checkExpirationDates() {
    try {
      // Get products expiring within 7 days
      const result = await pool.query(`
        SELECT p.sku, p.name, p.expires_on AS expiration, s.company_name AS supplier_name
        FROM products p
        LEFT JOIN suppliers s ON s.id = p.supplier_id
        WHERE p.is_expirable AND p.expires_on IS NOT NULL
          AND p.expires_on <= CURRENT_DATE + 7 AND p.expires_on > CURRENT_DATE
          AND p.archived_at IS NULL
      `);

      if (result.rows.length > 0) {
        // Group products by days until expiry
        const groupedProducts = {};
        result.rows.forEach(product => {
          const daysUntilExpiry = Math.ceil((new Date(product.expiration) - new Date()) / (1000 * 60 * 60 * 24));
          if (!groupedProducts[daysUntilExpiry]) {
            groupedProducts[daysUntilExpiry] = [];
          }
          groupedProducts[daysUntilExpiry].push(product);
        });

        // Create notifications for each group
        for (const [days, products] of Object.entries(groupedProducts)) {
          const productList = products.map(p => `${p.name} (${p.sku})`).join(', ');

          await this.createBulkNotification({
            title: '⏰ Expiration Alert',
            message: `${products.length} product(s) expire in ${days} day(s): ${productList}`,
            type: 'expiration_alert',
            priority: 'urgent',
            category: 'expiration',
            metadata: {
              days_until_expiry: parseInt(days),
              product_count: products.length,
              products: products.map(p => ({
                sku: p.sku,
                name: p.name,
                expiration_date: p.expiration,
                supplier_name: p.supplier_name
              }))
            }
          });
        }
      }

      return result.rows;
    } catch (error) {
      console.error('Error checking expiration dates:', error);
      throw error;
    }
  }

  // Check fast-moving products
  static async checkFastMovingProducts() {
    try {
      // Fast-moving = 50 or more units went out on orders in the last 30 days (from the stock ledger).
      const result = await pool.query(`
        SELECT p.sku, p.name, p.stock_on_hand AS quantity, s.company_name AS supplier_name, sold.units AS sales_count_30_days
        FROM products p
        JOIN (SELECT product_id, -SUM(quantity_change) AS units FROM stock_movements
              WHERE type = 'order' AND created_at > NOW() - INTERVAL '30 days' GROUP BY product_id) sold ON sold.product_id = p.id
        LEFT JOIN suppliers s ON s.id = p.supplier_id
        WHERE sold.units >= 50 AND p.stock_on_hand < 200 AND p.archived_at IS NULL
      `);

      if (result.rows.length > 0) {
        // Create a single notification for all fast-moving products to avoid spam
        const productList = result.rows.map(p =>
          `"${p.name}" (${p.sku}): ${p.quantity} units (Sold ${p.sales_count_30_days} units in 30 days)`
        ).join(', ');

        // Use a more specific title to prevent duplicates
        const title = `🚨 URGENT: Fast-Moving Product Low Stock - ${result.rows.length} Products`;

        await this.createBulkNotification({
          title: title,
          message: `${result.rows.length} fast-moving product(s) are below 200 units: ${productList}`,
          type: 'fast_moving_alert',
          priority: 'critical',
          category: 'urgent',
          metadata: {
            product_count: result.rows.length,
            products: result.rows.map(p => ({
              sku: p.sku,
              name: p.name,
              current_stock: p.quantity,
              supplier_name: p.supplier_name,
              sales_count_30_days: p.sales_count_30_days
            }))
          }
        });
      }

      return result.rows;
    } catch (error) {
      console.error('Error checking fast-moving products:', error);
      throw error;
    }
  }
}

module.exports = NotificationService;
