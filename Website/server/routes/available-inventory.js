// The online boutique's catalogue per section (mounted at /api/available-inventory).
// GET is public; PUT (staff "Manage catalogue") replaces the products of the sections sent.
const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../config/db');
const { broadcastAvailableInventoryUpdate } = require('../broadcast');
const { toStaffId } = require('../services/stock');

const router = express.Router();

// Boutique section keys used by the web app -> category slugs.
const SECTION_TO_SLUG = {
  packaging: 'packaging', beverages: 'beverages', food: 'food', kitchenware: 'kitchenware',
  homeDecor: 'home-decor', faceAndBody: 'face-body', clothing: 'clothing-accessories',
  customization: 'customization', others: 'others',
};
const SLUG_TO_SECTION = Object.fromEntries(Object.entries(SECTION_TO_SLUG).map(([k, v]) => [v, k]));

const verifyToken = (req, res, next) => {
  const token = (req.headers.authorization || '').split(' ')[1];
  if (!token) return res.status(401).json({ success: false, message: 'No token provided' });
  try { req.user = jwt.verify(token, process.env.JWT_SECRET); next(); } catch (err) {
    return res.status(401).json({ success: false, message: 'Invalid token' });
  }
};

router.get('/', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.slug, p.sku, p.name, p.selling_price AS unit_price, pc.name AS inventory_category, p.image_url
      FROM shop_listings sl
      JOIN categories c ON c.id = sl.category_id
      JOIN products p ON p.id = sl.product_id
      JOIN categories pc ON pc.id = p.category_id
      WHERE p.archived_at IS NULL
      ORDER BY c.sort_order, p.name`);
    const byCategory = {};
    for (const row of result.rows) {
      const key = SLUG_TO_SECTION[row.slug] || row.slug;
      (byCategory[key] ||= []).push({
        sku: row.sku, name: row.name, unit_price: row.unit_price, image_url: row.image_url,
        image_data: null, inventory_category: row.inventory_category,
      });
    }
    res.json({ success: true, available: byCategory });
  } catch (err) {
    console.error('Available inventory:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch available inventory' });
  }
});

router.use(verifyToken);

router.put('/', async (req, res) => {
  const { available } = req.body || {}; // { sectionKey: [sku, ...], ... }
  if (!available || typeof available !== 'object') return res.status(400).json({ success: false, message: 'Invalid payload' });
  if (!req.user?.user_id) return res.status(403).json({ success: false, message: 'Staff access required' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [key, skus] of Object.entries(available)) {
      const slug = SECTION_TO_SLUG[key] || key;
      const cat = await client.query('SELECT id FROM categories WHERE slug = $1', [slug]);
      if (!cat.rows.length) continue;
      await client.query('DELETE FROM shop_listings WHERE category_id = $1', [cat.rows[0].id]);
      const list = Array.isArray(skus) ? skus : [];
      if (list.length) {
        await client.query(
          `INSERT INTO shop_listings (category_id, product_id, staff_id)
           SELECT $1, p.id, $3 FROM products p WHERE p.sku = ANY($2::text[]) AND p.archived_at IS NULL
           ON CONFLICT DO NOTHING`,
          [cat.rows[0].id, list, toStaffId(req.user.user_id)]);
      }
    }
    await client.query('COMMIT');
    broadcastAvailableInventoryUpdate();
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Save available inventory:', err.message);
    res.status(500).json({ success: false, message: 'Failed to save available inventory' });
  } finally {
    client.release();
  }
});

module.exports = router;
