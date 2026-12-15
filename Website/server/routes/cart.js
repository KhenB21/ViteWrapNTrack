const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const verifyJwt = require('../middleware/verifyJwt');
const NotificationService = require('../services/notificationService');
const { createOrder } = require('../services/orders');

// Apply authentication middleware to all routes
router.use(verifyJwt());

// What a customer sees when they ask for more than we have. Deliberately
// without the stock number — that's internal; staff get it in a notification.
const OVER_STOCK_MESSAGE =
  "We can't add that many of this item right now. Our team has been notified and may reach out to help with a larger order.";

const notifyOverStock = ({ req, sku, productName, requested, inStock }) =>
  NotificationService.notifyOverStock({
    customerId: req.user?.customer_id,
    customerName: req.user?.name,
    sku,
    productName,
    requested,
    inStock,
  });

// GET /api/cart - Get customer's cart
router.get('/', async (req, res) => {
  try {
    const customerId = req.user.customer_id;
    
    // If user is not a customer (e.g., admin), return empty cart
    if (!customerId) {
      return res.json({
        success: true,
        cart: [],
        totals: {
          itemCount: 0,
          cartTotal: 0
        }
      });
    }

    const result = await pool.query(`
      SELECT
        p.id AS cart_id,
        p.sku,
        p.name as product_name,
        p.description,
        p.selling_price AS unit_price,
        p.image_url,
        NULL AS image_data,
        p.stock_on_hand as available_stock,
        cc.quantity,
        (p.selling_price * cc.quantity) as total_price,
        cc.added_at,
        cc.added_at AS updated_at
      FROM cart_items cc
      JOIN products p ON p.id = cc.product_id
      WHERE cc.customer_id = $1
      ORDER BY cc.added_at DESC
    `, [customerId]);

    // Calculate cart totals
    const cartTotal = result.rows.reduce((sum, item) => sum + parseFloat(item.total_price), 0);
    const itemCount = result.rows.reduce((sum, item) => sum + item.quantity, 0);

    res.json({
      success: true,
      cart: result.rows,
      totals: {
        itemCount,
        cartTotal: parseFloat(cartTotal.toFixed(2))
      }
    });
  } catch (error) {
    console.error('Error fetching cart:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch cart'
    });
  }
});

// POST /api/cart/add - Add item to cart
router.post('/add', async (req, res) => {
  try {
    const { sku, quantity = 1 } = req.body;
    const customerId = req.user.customer_id;

    // If user is not a customer (e.g., admin), return success but don't add to cart
    if (!customerId) {
      return res.json({
        success: true,
        message: 'Cart functionality not available for admin users'
      });
    }

    if (!sku || quantity <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Valid SKU and quantity are required'
      });
    }

    // Check if product exists and is available
    const productResult = await pool.query(
      'SELECT id, sku, name, selling_price AS unit_price, stock_on_hand as stock_quantity FROM products WHERE sku = $1 AND archived_at IS NULL',
      [sku]
    );

    if (productResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    const product = productResult.rows[0];
    
    if (product.stock_quantity < quantity) {
      await notifyOverStock({ req, sku, productName: product.name, requested: quantity, inStock: product.stock_quantity });
      return res.status(400).json({ success: false, code: 'insufficient_stock', message: OVER_STOCK_MESSAGE });
    }

    // Check if item already exists in cart
    const existingItem = await pool.query(
      'SELECT quantity FROM cart_items WHERE customer_id = $1 AND product_id = $2',
      [customerId, product.id]
    );

    if (existingItem.rows.length > 0) {
      // Update existing item quantity
      const newQuantity = existingItem.rows[0].quantity + quantity;
      
      if (newQuantity > product.stock_quantity) {
        await notifyOverStock({ req, sku, productName: product.name, requested: newQuantity, inStock: product.stock_quantity });
        return res.status(400).json({ success: false, code: 'insufficient_stock', message: OVER_STOCK_MESSAGE });
      }

      await pool.query(
        'UPDATE cart_items SET quantity = $1 WHERE customer_id = $2 AND product_id = $3',
        [newQuantity, customerId, product.id]
      );
    } else {
      // Add new item to cart
      await pool.query(
        'INSERT INTO cart_items (customer_id, product_id, quantity) VALUES ($1, $2, $3)',
        [customerId, product.id, quantity]
      );
    }

    res.json({
      success: true,
      message: 'Item added to cart successfully'
    });
  } catch (error) {
    console.error('Error adding item to cart:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to add item to cart'
    });
  }
});

// PUT /api/cart/update - Update item quantity in cart
router.put('/update', async (req, res) => {
  try {
    const { sku, quantity } = req.body;
    const customerId = req.user.customer_id;

    // If user is not a customer (e.g., admin), return success but don't update cart
    if (!customerId) {
      return res.json({
        success: true,
        message: 'Cart functionality not available for admin users'
      });
    }

    if (!sku || quantity < 0) {
      return res.status(400).json({
        success: false,
        message: 'Valid SKU and non-negative quantity are required'
      });
    }

    // Check stock availability
    const productResult = await pool.query(
      'SELECT id, name, stock_on_hand as stock_quantity FROM products WHERE sku = $1',
      [sku]
    );

    if (productResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    const stockQuantity = productResult.rows[0].stock_quantity;
    
    if (quantity > stockQuantity) {
      await notifyOverStock({ req, sku, productName: productResult.rows[0].name, requested: quantity, inStock: stockQuantity });
      return res.status(400).json({ success: false, code: 'insufficient_stock', message: OVER_STOCK_MESSAGE });
    }

    if (quantity === 0) {
      // Remove item from cart
      await pool.query(
        'DELETE FROM cart_items WHERE customer_id = $1 AND product_id = $2',
        [customerId, productResult.rows[0].id]
      );
    } else {
      // Update quantity
      const result = await pool.query(
        'UPDATE cart_items SET quantity = $1 WHERE customer_id = $2 AND product_id = $3',
        [quantity, customerId, productResult.rows[0].id]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({
          success: false,
          message: 'Item not found in cart'
        });
      }
    }

    res.json({
      success: true,
      message: 'Cart updated successfully'
    });
  } catch (error) {
    console.error('Error updating cart:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update cart'
    });
  }
});

// DELETE /api/cart/remove - Remove item from cart
router.delete('/remove', async (req, res) => {
  try {
    const { sku } = req.body;
    const customerId = req.user.customer_id;

    // If user is not a customer (e.g., admin), return success but don't remove from cart
    if (!customerId) {
      return res.json({
        success: true,
        message: 'Cart functionality not available for admin users'
      });
    }

    if (!sku) {
      return res.status(400).json({
        success: false,
        message: 'SKU is required'
      });
    }

    const result = await pool.query(
      'DELETE FROM cart_items WHERE customer_id = $1 AND product_id = (SELECT id FROM products WHERE sku = $2)',
      [customerId, sku]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Item not found in cart'
      });
    }

    res.json({
      success: true,
      message: 'Item removed from cart successfully'
    });
  } catch (error) {
    console.error('Error removing item from cart:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to remove item from cart'
    });
  }
});

// DELETE /api/cart/clear - Clear entire cart
router.delete('/clear', async (req, res) => {
  try {
    const customerId = req.user.customer_id;

    // If user is not a customer (e.g., admin), return success but don't clear cart
    if (!customerId) {
      return res.json({
        success: true,
        message: 'Cart functionality not available for admin users'
      });
    }

    await pool.query(
      'DELETE FROM cart_items WHERE customer_id = $1',
      [customerId]
    );

    res.json({
      success: true,
      message: 'Cart cleared successfully'
    });
  } catch (error) {
    console.error('Error clearing cart:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to clear cart'
    });
  }
});

// GET /api/cart/count - Get cart item count
router.get('/count', async (req, res) => {
  try {
    const customerId = req.user.customer_id;

    // If user is not a customer (e.g., admin), return 0 count
    if (!customerId) {
      return res.json({
        success: true,
        itemCount: 0
      });
    }

    const result = await pool.query(
      'SELECT COALESCE(SUM(quantity), 0) AS item_count FROM cart_items WHERE customer_id = $1',
      [customerId]
    );

    res.json({
      success: true,
      itemCount: parseInt(result.rows[0].item_count)
    });
  } catch (error) {
    console.error('Error getting cart count:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get cart count'
    });
  }
});

// POST /api/cart/checkout - Convert cart to order
router.post('/checkout', async (req, res) => {
  let client;
  try {
    const customerId = req.user.customer_id;
    const { 
      shipping_address, 
      payment_method, 
      payment_type = 'Online',
      remarks = '',
      expected_delivery 
    } = req.body;

    // If user is not a customer (e.g., admin), return error
    if (!customerId) {
      return res.status(400).json({
        success: false,
        message: 'Checkout functionality not available for admin users'
      });
    }

    if (!shipping_address || !payment_method) {
      return res.status(400).json({
        success: false,
        message: 'Shipping address and payment method are required'
      });
    }

    // Cash on Delivery is not offered for customer orders.
    const isCod = (value) => /^\s*(cod|cash on delivery)\s*$/i.test(String(value || ''));
    if (isCod(payment_method) || isCod(payment_type)) {
      return res.status(400).json({
        success: false,
        message: 'Cash on Delivery is not available'
      });
    }

    client = await pool.connect();
    await client.query('BEGIN');

    // Get customer details
    const customerResult = await client.query(
      'SELECT full_name AS name, email AS email_address, phone AS phone_number FROM customers WHERE id = $1',
      [customerId]
    );

    if (customerResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        success: false,
        message: 'Customer not found'
      });
    }

    const customer = customerResult.rows[0];

    // Get cart items (prices are frozen onto the order lines below)
    const cartResult = await client.query(`
      SELECT p.id AS product_id, p.sku, p.name, p.selling_price AS unit_price, p.cost_price, cc.quantity
      FROM cart_items cc
      JOIN products p ON p.id = cc.product_id
      WHERE cc.customer_id = $1
    `, [customerId]);

    if (cartResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Cart is empty'
      });
    }

    // Every order ships in a box: at least one cart item must be a product staff
    // published under Packaging (same rule as the mobile/website gift builder).
    const boxResult = await client.query(`
      SELECT 1
      FROM cart_items cc
      JOIN shop_listings sl ON sl.product_id = cc.product_id
      JOIN categories c ON c.id = sl.category_id AND c.slug = 'packaging'
      WHERE cc.customer_id = $1
      LIMIT 1
    `, [customerId]);
    if (boxResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Your order has no box. Every order must include one box from Packaging. Orders with only products cannot be placed.'
      });
    }

    const totalCost = cartResult.rows.reduce((sum, item) =>
      sum + (parseFloat(item.unit_price) * item.quantity), 0
    );

    const order = await createOrder(client, {
      customerId,
      source: 'storefront',
      status: 'Order Placed',
      expectedDelivery: expected_delivery || null,
      remarks: remarks || null,
      paymentMethod: payment_method,
      paymentType: payment_type,
      accountName: customer.name,
      items: cartResult.rows.map((i) => ({
        productId: i.product_id, quantity: i.quantity,
        price: Number(i.unit_price) || 0, cost: i.cost_price == null ? null : Number(i.cost_price),
      })),
      shipTo: { name: customer.name, phone: customer.phone_number, address: shipping_address },
      note: 'Order created from cart checkout',
    });
    const orderId = order.order_number;

    await client.query('DELETE FROM cart_items WHERE customer_id = $1', [customerId]);

    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Order placed successfully',
      orderId,
      totalCost: parseFloat(totalCost.toFixed(2))
    });
  } catch (error) {
    if (client) {
      await client.query('ROLLBACK');
    }
    console.error('Error during checkout:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to process checkout'
    });
  } finally {
    if (client) {
      client.release();
    }
  }
});

module.exports = router;
