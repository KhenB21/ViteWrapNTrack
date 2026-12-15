const express = require('express');
const multer  = require('multer');
const jwt     = require('jsonwebtoken');
const router  = express.Router();
const pool    = require('../config/db');
const { uploadImage, removeImage } = require('../services/images');
const { toStaffId } = require('../services/stock');

const ALLOWED_MIME = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_MIME.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPG, PNG, and WEBP images are allowed'), false);
  }
});

const VALID_CATEGORIES = ['wedding', 'corporate', 'bespoke'];

// Employee-only middleware — requires a user JWT (not a customer JWT)
function verifyEmployee(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'No token provided' });
  }
  try {
    const decoded = jwt.verify(auth.split(' ')[1], process.env.JWT_SECRET);
    if (!decoded.user_id) {
      return res.status(403).json({ success: false, message: 'Employee access required' });
    }
    req.user = decoded;
    next();
  } catch {
    return res.status(401).json({ success: false, message: 'Invalid or expired token' });
  }
}

// ─── Shared SQL fragment ───────────────────────────────────────────────────────
// Old showcase_bundles fields from bundles + its cover photo.
const BUNDLE_SELECT = `
  b.id, b.category, b.title, b.description, b.is_visible AS is_active,
  cov.url AS cover_image_url, NULL AS cover_image, NULL AS cover_image_mime,
  b.staff_id AS created_by, b.created_at, b.updated_at`;
const BUNDLE_FROM = `bundles b LEFT JOIN bundle_images cov ON cov.bundle_id = b.id AND cov.is_cover`;
const GALLERY_SELECT = `id, sort_order, NULL AS image_mime, url AS image_url, NULL AS image_data`;

router.get('/', async (req, res) => {
  try {
    const params = [];
    const where = ['b.is_visible', 'b.archived_at IS NULL'];
    if (req.query.category) {
      const cat = String(req.query.category).toLowerCase();
      if (!VALID_CATEGORIES.includes(cat)) return res.status(400).json({ success: false, message: 'Invalid category' });
      params.push(cat);
      where.push(`b.category = $${params.length}`);
    }
    const result = await pool.query(
      `SELECT ${BUNDLE_SELECT} FROM ${BUNDLE_FROM} WHERE ${where.join(' AND ')} ORDER BY b.created_at DESC`, params);
    res.json({ success: true, bundles: result.rows });
  } catch (err) {
    console.error('Showcase list:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch showcase bundles' });
  }
});

router.get('/manage/all', verifyEmployee, async (req, res) => {
  try {
    const result = await pool.query(`SELECT ${BUNDLE_SELECT} FROM ${BUNDLE_FROM} WHERE b.archived_at IS NULL ORDER BY b.created_at DESC`);
    res.json({ success: true, bundles: result.rows });
  } catch (err) {
    console.error('Showcase manage:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch bundles' });
  }
});

const bundleItems = (client, bundleId) => client.query(
  `SELECT bi.product_id AS id, p.sku, bi.quantity, p.name AS item_name, p.selling_price AS unit_price, p.image_url
   FROM bundle_items bi JOIN products p ON p.id = bi.product_id
   WHERE bi.bundle_id = $1 ORDER BY p.name`, [bundleId]);

router.get('/:id', async (req, res) => {
  try {
    const found = await pool.query(`SELECT ${BUNDLE_SELECT} FROM ${BUNDLE_FROM} WHERE b.id = $1 AND b.archived_at IS NULL`, [req.params.id]);
    if (!found.rows.length) return res.status(404).json({ success: false, message: 'Bundle not found' });
    const bundle = found.rows[0];
    const [items, gallery] = await Promise.all([
      bundleItems(pool, req.params.id),
      pool.query('SELECT COUNT(*)::int AS cnt FROM bundle_images WHERE bundle_id = $1 AND NOT is_cover', [req.params.id]),
    ]);
    bundle.bundle_items = items.rows;
    bundle.gallery_image_count = gallery.rows[0].cnt;
    res.json({ success: true, bundle });
  } catch (err) {
    console.error('Showcase bundle:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch bundle' });
  }
});

const MAX_GALLERY = 10;

router.get('/:id/gallery', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT ${GALLERY_SELECT} FROM bundle_images WHERE bundle_id = $1 AND NOT is_cover ORDER BY sort_order, id`, [req.params.id]);
    res.json({ success: true, images: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch gallery images' });
  }
});

router.post('/:id/gallery', verifyEmployee, upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: 'Image file is required' });
  try {
    const exists = await pool.query('SELECT 1 FROM bundles WHERE id = $1', [req.params.id]);
    if (!exists.rows.length) return res.status(404).json({ success: false, message: 'Bundle not found' });
    const count = await pool.query(
      'SELECT COUNT(*)::int AS cnt, COALESCE(MAX(sort_order), -1) + 1 AS next FROM bundle_images WHERE bundle_id = $1 AND NOT is_cover', [req.params.id]);
    if (count.rows[0].cnt >= MAX_GALLERY) {
      return res.status(400).json({ success: false, message: `Maximum ${MAX_GALLERY} gallery images per bundle` });
    }
    const uploaded = await uploadImage(req.file.buffer, 'bundles');
    const result = await pool.query(
      `INSERT INTO bundle_images (bundle_id, url, public_id, is_cover, sort_order) VALUES ($1, $2, $3, false, $4)
       RETURNING ${GALLERY_SELECT}`, [req.params.id, uploaded.url, uploaded.public_id, count.rows[0].next]);
    res.status(201).json({ success: true, image: result.rows[0] });
  } catch (err) {
    console.error('Gallery upload:', err.message);
    res.status(500).json({ success: false, message: 'Failed to upload gallery image' });
  }
});

router.delete('/:id/gallery/:imageId', verifyEmployee, async (req, res) => {
  try {
    const result = await pool.query(
      'DELETE FROM bundle_images WHERE id = $1 AND bundle_id = $2 AND NOT is_cover RETURNING public_id', [req.params.imageId, req.params.id]);
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'Gallery image not found' });
    removeImage(result.rows[0].public_id);
    res.json({ success: true, message: 'Gallery image deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to delete gallery image' });
  }
});

router.put('/:id/items', verifyEmployee, async (req, res) => {
  const { items } = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ success: false, message: 'items must be an array' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const exists = await client.query('SELECT 1 FROM bundles WHERE id = $1', [req.params.id]);
    if (!exists.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Bundle not found' });
    }
    await client.query('DELETE FROM bundle_items WHERE bundle_id = $1', [req.params.id]);
    for (const item of items) {
      if (!item.sku || !item.quantity || Number(item.quantity) < 1) continue;
      const product = await client.query('SELECT id FROM products WHERE sku = $1', [item.sku]);
      if (!product.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: `SKU ${item.sku} not found in inventory` });
      }
      await client.query(
        `INSERT INTO bundle_items (bundle_id, product_id, quantity) VALUES ($1, $2, $3)
         ON CONFLICT (bundle_id, product_id) DO UPDATE SET quantity = bundle_items.quantity + EXCLUDED.quantity`,
        [req.params.id, product.rows[0].id, parseInt(item.quantity, 10)]);
    }
    const saved = await bundleItems(client, req.params.id);
    await client.query('COMMIT');
    res.json({ success: true, items: saved.rows });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Bundle items:', err.message);
    res.status(500).json({ success: false, message: 'Failed to save bundle items' });
  } finally {
    client.release();
  }
});

async function setCover(client, bundleId, file) {
  const uploaded = await uploadImage(file.buffer, 'bundles');
  const old = await client.query('DELETE FROM bundle_images WHERE bundle_id = $1 AND is_cover RETURNING public_id', [bundleId]);
  await client.query(
    'INSERT INTO bundle_images (bundle_id, url, public_id, is_cover, sort_order) VALUES ($1, $2, $3, true, 0)',
    [bundleId, uploaded.url, uploaded.public_id]);
  old.rows.forEach((r) => removeImage(r.public_id));
}

function readBundle(body) {
  const { title, description, category } = body;
  if (!title || !description || !category) return { error: 'Title, description, and category are required' };
  const cat = String(category).toLowerCase();
  if (!VALID_CATEGORIES.includes(cat)) return { error: 'Category must be wedding, corporate, or bespoke' };
  return { title: title.trim(), description: description.trim(), category: cat };
}

router.post('/', verifyEmployee, upload.single('cover_image'), async (req, res) => {
  const b = readBundle(req.body);
  if (b.error) return res.status(400).json({ success: false, message: b.error });
  if (!req.file) return res.status(400).json({ success: false, message: 'Cover image is required' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const made = await client.query(
      `INSERT INTO bundles (category, title, description, staff_id, is_visible) VALUES ($1, $2, $3, $4, true)
       RETURNING id, category, title, description, is_visible AS is_active, created_at`,
      [b.category, b.title, b.description, toStaffId(req.user.user_id)]);
    await setCover(client, made.rows[0].id, req.file);
    await client.query('COMMIT');
    res.status(201).json({ success: true, bundle: made.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Create bundle:', err.message);
    res.status(500).json({ success: false, message: 'Failed to create bundle' });
  } finally {
    client.release();
  }
});

router.put('/:id', verifyEmployee, upload.single('cover_image'), async (req, res) => {
  const b = readBundle(req.body);
  if (b.error) return res.status(400).json({ success: false, message: b.error });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE bundles SET title = $1, description = $2, category = $3 WHERE id = $4
       RETURNING id, category, title, description, is_visible AS is_active, updated_at`,
      [b.title, b.description, b.category, req.params.id]);
    if (!updated.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Bundle not found' });
    }
    if (req.file) await setCover(client, req.params.id, req.file);
    await client.query('COMMIT');
    res.json({ success: true, bundle: updated.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Update bundle:', err.message);
    res.status(500).json({ success: false, message: 'Failed to update bundle' });
  } finally {
    client.release();
  }
});

router.patch('/:id/toggle', verifyEmployee, async (req, res) => {
  try {
    const result = await pool.query(
      'UPDATE bundles SET is_visible = NOT is_visible WHERE id = $1 RETURNING id, is_visible AS is_active', [req.params.id]);
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'Bundle not found' });
    res.json({ success: true, bundle: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to toggle bundle status' });
  }
});

// Deletes the bundle and its photos. A bundle that orders point to is archived instead.
router.delete('/:id', verifyEmployee, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const used = await client.query('SELECT 1 FROM orders WHERE bundle_id = $1 LIMIT 1', [req.params.id]);
    let photos = [];
    let found;
    if (used.rows.length) {
      found = await client.query('UPDATE bundles SET archived_at = now(), is_visible = false WHERE id = $1 RETURNING id', [req.params.id]);
    } else {
      photos = (await client.query('SELECT public_id FROM bundle_images WHERE bundle_id = $1', [req.params.id])).rows;
      found = await client.query('DELETE FROM bundles WHERE id = $1 RETURNING id', [req.params.id]);
    }
    await client.query('COMMIT');
    if (!found.rows.length) return res.status(404).json({ success: false, message: 'Bundle not found' });
    photos.forEach((p) => removeImage(p.public_id));
    res.json({ success: true, message: 'Bundle deleted' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Delete bundle:', err.message);
    res.status(500).json({ success: false, message: 'Failed to delete bundle' });
  } finally {
    client.release();
  }
});

module.exports = router;
