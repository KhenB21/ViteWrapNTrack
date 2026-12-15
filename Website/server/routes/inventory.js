const express = require('express');
const multer = require('multer');
const router = express.Router();
const pool = require('../config/db');
const { broadcastInventoryUpdate, broadcastInventoryCreated, broadcastInventoryArchived, broadcastInventoryRestored } = require('../broadcast');

// Configure multer for memory storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'), false);
    }
  }
});

// Middleware to verify JWT token (reusing from existing patterns)
const jwt = require('jsonwebtoken');

const verifyToken = (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    return res.status(401).json({
      success: false,
      message: 'No token provided'
    });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'Invalid token'
    });
  }
};

// Apply authentication middleware to all inventory routes except public ones
// router.use(verifyToken);


const toNumberOrNull = (value) => {
  if (value === '' || value === null || typeof value === 'undefined') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const allowedInventoryRoles = new Set([
  'admin',
  'super_admin',
  'operations_manager',
  'sales_manager',
  'business_developer',
  'creatives',
  'assistant_sales',
  'packer'
]);

const requireInventoryStaff = (req, res, next) => {
  const role = String(req.user?.role || '').toLowerCase();
  if (!allowedInventoryRoles.has(role)) {
    return res.status(403).json({
      success: false,
      message: 'Inventory scanner lookup is restricted to authorized staff'
    });
  }
  next();
};

// Roles that may view inventory (via optionalVerifyToken) but never mutate it.
const readOnlyInventoryRoles = new Set(['creatives', 'packer']);

const requireInventoryWrite = (req, res, next) => {
  const role = String(req.user?.role || '').toLowerCase();
  if (readOnlyInventoryRoles.has(role)) {
    return res.status(403).json({
      success: false,
      message: 'Your role has read-only access to inventory.'
    });
  }
  next();
};

// Adding or removing stock is limited to these roles on every client (web and
// mobile), and each movement must say why it happened. Mirrors
// STOCK_ADJUST_ROLES in Website/client/src/constants/stockReasons.js and
// Mobile/src/constants/stockReasons.js.
const STOCK_ADJUST_ROLES = new Set(['admin', 'super_admin', 'operations_manager']);

const requireStockAdjust = (req, res, next) => {
  const role = String(req.user?.role || '').toLowerCase();
  if (!STOCK_ADJUST_ROLES.has(role)) {
    return res.status(403).json({
      success: false,
      message: 'Only Admin and Operations Manager accounts can add or remove stock.'
    });
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length < 3) {
    return res.status(400).json({
      success: false,
      message: 'A reason is required for every stock adjustment.'
    });
  }
  req.body.reason = reason;
  next();
};

const toBoolean = (value) => value === 'true' || value === true;

const getActor = (req) => {
  if (!req.user) return null;
  return req.user.employee_id || req.user.user_id || req.user.id || req.user.email || req.user.username || null;
};

// { id, name } for the "updated by" real-time UI — never expose more than that.
const getActorInfo = (req) => {
  if (!req.user) return null;
  const id = req.user.user_id || req.user.employee_id || req.user.id || null;
  const name = req.user.name || null;
  if (!id && !name) return null;
  return { id, name };
};

const getStockStatus = (quantity, reorderLevel) => {
  const qty = Number(quantity || 0);
  const reorder = Number(reorderLevel || 0);
  if (qty <= 0) return 'Out of Stock';
  if (qty <= reorder) return 'Low Stock';
  return 'In Stock';
};

const categoryCodeMap = {
  box: 'BOX',
  boxes: 'BOX',
  ribbon: 'RIB',
  ribbons: 'RIB',
  wrap: 'WRAP',
  wraps: 'WRAP',
  'gift wraps': 'WRAP',
  card: 'CARD',
  cards: 'CARD',
  bag: 'BAG',
  bags: 'BAG',
  accessories: 'ACC',
  accessory: 'ACC',
  gift: 'GIFT',
  'gift items': 'GIFT',
  stationery: 'STAT',
  'party supplies': 'PARTY'
};

const getCategoryCode = (category = '') => {
  const normalized = String(category).trim().toLowerCase();
  if (categoryCodeMap[normalized]) return categoryCodeMap[normalized];
  const words = normalized.match(/[a-z0-9]+/g) || [];
  if (words.length > 1) {
    const initials = words.map(word => word[0]).join('').toUpperCase();
    if (initials.length >= 2) return initials.slice(0, 5);
  }
  const compact = normalized.replace(/[^a-z0-9]/g, '').toUpperCase();
  return (compact || 'ITEM').slice(0, 5);
};
// Middleware: tries to verify JWT but never blocks — records performed_by when token present
const optionalVerifyToken = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (authHeader) {
    const token = (authHeader.split(' ')[1] || '').trim();
    try {
      req.user = jwt.verify(token, process.env.JWT_SECRET);
    } catch (_) { /* invalid or expired — proceed without user */ }
  }
  next();
};

// Customers (and anonymous callers) hit GET /api/inventory too, so cost_price
// must never reach them: it is the business's buying price, not a product
// attribute. Customer roles are stripped alongside anonymous callers.
const CUSTOMER_ROLES = new Set(['customer', '']);
const canSeeCost = (req) => {
  if (!req.user) return false;
  return !CUSTOMER_ROLES.has(String(req.user.role || '').toLowerCase());
};


// ---- New-schema helpers -----------------------------------------------------
const L = require('../db/legacy');
const { moveStock, movementsSql, movementsWindow, toStaffId, categoryId } = require('../services/stock');
const { uploadImage, removeImage } = require('../services/images');

const actorId = (req) => toStaffId(req.user?.user_id ?? req.user?.id);

// Products still on open orders vs. already delivered (same meaning as before).
const ORDER_QTY_CTE = `
  order_quantities AS (
    SELECT oi.product_id,
           SUM(CASE WHEN o.status NOT IN ('Order Received', 'Completed', 'Cancelled') THEN oi.quantity ELSE 0 END) AS ordered_quantity,
           SUM(CASE WHEN o.status IN ('Order Received', 'Completed') THEN oi.quantity ELSE 0 END) AS delivered_quantity
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    GROUP BY oi.product_id
  )`;

const listProducts = (where) => pool.query(`
  WITH ${ORDER_QTY_CTE}
  SELECT i.*, COALESCE(oq.ordered_quantity, 0) AS ordered_quantity, COALESCE(oq.delivered_quantity, 0) AS delivered_quantity
  FROM ${L.inventoryItems} i
  LEFT JOIN order_quantities oq ON oq.product_id = i.id
  WHERE ${where}
  ORDER BY i.name ASC`);

const getProduct = (client, sku, activeOnly = true) => client.query(
  `SELECT i.* FROM ${L.inventoryItems} i WHERE i.sku = $1 ${activeOnly ? 'AND i.is_active' : ''}`, [sku]);

const hideCost = (req, row) => (canSeeCost(req) ? row : (({ cost_price, ...rest }) => rest)(row));

// Same SKU pattern as before: CATEGORYCODE-000001
const generateSku = async (category, client) => {
  const code = getCategoryCode(category);
  const { rows } = await client.query(
    `SELECT COALESCE(MAX(substring(sku FROM '-([0-9]{6})$')::int), 0) AS n FROM products WHERE sku ~ '-[0-9]{6}$'`);
  return `${code}-${String(Number(rows[0].n) + 1).padStart(6, '0')}`;
};

const logActivity = (req, action, sku, details) => pool.query(
  `INSERT INTO activity_logs (actor_type, actor_id, action, entity_type, entity_id, details)
   VALUES ('staff', $1, $2, 'product', $3, $4)`,
  [actorId(req), action, sku, details ? JSON.stringify(details) : null]
).catch((e) => console.error('activity log failed:', e.message));

// ---- Routes -----------------------------------------------------------------

// GET /api/inventory/archived
router.get('/archived', async (req, res) => {
  try {
    const result = await listProducts('NOT i.is_active');
    return res.json({ success: true, archivedInventory: result.rows });
  } catch (error) {
    console.error('Error fetching archived inventory:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch archived inventory' });
  }
});

// GET /api/inventory  (public: the shop also lists products; cost is hidden from customers)
router.get('/', optionalVerifyToken, async (req, res) => {
  try {
    const result = await listProducts('i.is_active');
    return res.json({ success: true, inventory: result.rows.map((r) => hideCost(req, r)) });
  } catch (error) {
    console.error('Error fetching inventory:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch inventory' });
  }
});

// GET /api/inventory/scan/:code  (SKU, barcode or QR)
router.get('/scan/:code', verifyToken, requireInventoryStaff, async (req, res) => {
  const { code } = req.params;
  try {
    const result = await pool.query(
      `SELECT i.* FROM ${L.inventoryItems} i WHERE i.is_active AND (i.sku = $1 OR i.barcode_value = $1) LIMIT 1`, [code]);
    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'No active product found for this scanned code' });
    }
    return res.json({ success: true, item: result.rows[0] });
  } catch (error) {
    console.error('Error looking up scanned code:', code, error.message);
    return res.status(500).json({ success: false, message: 'Failed to look up scanned code' });
  }
});

// GET /api/inventory/movements/:sku
router.get('/movements/:sku', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM (${movementsSql} WHERE p.sku = $1 ${movementsWindow}) x ORDER BY created_at DESC, id DESC LIMIT 100`,
      [req.params.sku]);
    return res.json({ success: true, movements: result.rows });
  } catch (error) {
    console.error('Error fetching stock movements:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch stock movements' });
  }
});

// GET /api/inventory/:sku/image  -> the photo now lives in Cloudinary, so just point there.
router.get('/:sku/image', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT image_url FROM products WHERE sku = $1', [req.params.sku]);
    if (!rows.length || !rows[0].image_url) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=86400');
    return res.redirect(302, rows[0].image_url);
  } catch (error) {
    console.error('Error fetching product image:', error.message);
    return res.status(500).end();
  }
});

// GET /api/inventory/:sku
router.get('/:sku', optionalVerifyToken, async (req, res) => {
  try {
    const result = await getProduct(pool, req.params.sku);
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'Item not found' });
    return res.json({ success: true, item: hideCost(req, result.rows[0]) });
  } catch (error) {
    console.error('Error fetching inventory item:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch item' });
  }
});

// POST /api/inventory/add-stock  and  /stock-out
const stockRoute = (direction) => async (req, res) => {
  const { sku, quantity, reason } = req.body;
  const qty = Number(quantity);
  if (!sku || !Number.isInteger(qty) || qty <= 0) {
    return res.status(400).json({ success: false, message: 'SKU and positive quantity are required' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT id, name FROM products WHERE sku = $1 AND archived_at IS NULL', [sku]);
    if (!found.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Item not found' });
    }
    const change = direction === 'in' ? qty : -qty;
    const { previous, current } = await moveStock(client, {
      productId: found.rows[0].id, type: direction, change, reason, staffId: actorId(req),
    });
    await client.query('COMMIT');
    const product = { sku, name: found.rows[0].name, quantity: current };
    broadcastInventoryUpdate({
      action: direction === 'in' ? 'STOCK_IN' : 'STOCK_OUT', sku, product,
      previousQuantity: previous, newQuantity: current, adjustmentQuantity: qty,
      adjustmentType: direction === 'in' ? 'ADD' : 'REMOVE', updatedBy: getActorInfo(req),
    });
    return res.json({
      success: true,
      message: direction === 'in' ? `Added ${qty} units to ${sku}` : `Removed ${qty} units from ${sku}`,
      product,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === 'INSUFFICIENT_STOCK') {
      return res.status(400).json({ success: false, message: 'Stock out cannot make inventory negative' });
    }
    console.error('Error changing stock:', sku, error.message);
    return res.status(500).json({ success: false, message: direction === 'in' ? 'Failed to add stock' : 'Failed to remove stock' });
  } finally {
    client.release();
  }
};
router.post('/add-stock', optionalVerifyToken, requireStockAdjust, stockRoute('in'));
router.post('/stock-out', optionalVerifyToken, requireStockAdjust, stockRoute('out'));

// Reads the product form (multipart or JSON) into new-table values.
function readForm(body) {
  const blank = (v) => v === '' || v === null || typeof v === 'undefined';
  const barcode = blank(body.barcode) ? null : String(body.barcode).trim();
  const expirable = typeof body.expirable === 'undefined' ? undefined : toBoolean(body.expirable);
  return {
    name: typeof body.name === 'string' ? body.name.trim() : body.name,
    description: blank(body.description) ? null : body.description,
    category: body.category,
    quantity: Math.max(0, Number(toNumberOrNull(body.quantity) || 0)),
    unitPrice: toNumberOrNull(body.unit_price),
    costPrice: toNumberOrNull(body.cost_price),
    supplierId: toNumberOrNull(body.supplier_id),
    uom: blank(body.uom) ? null : String(body.uom),
    unitsPerUom: toNumberOrNull(body.conversion_qty),
    expirable,
    expiresOn: blank(body.expiration) ? null : body.expiration,
    reorderLevel: blank(body.reorder_level) ? null : Math.max(0, Number(body.reorder_level) || 0),
    barcode,
    image: body.image_data || null,
  };
}

const RETURNING = `RETURNING sku`;

async function saveImage(client, productId, file, dataUrl) {
  const uploaded = await uploadImage(file ? file.buffer : dataUrl, 'products');
  if (!uploaded) return;
  const old = await client.query('SELECT image_public_id FROM products WHERE id = $1', [productId]);
  await client.query('UPDATE products SET image_url = $1, image_public_id = $2 WHERE id = $3',
    [uploaded.url, uploaded.public_id, productId]);
  removeImage(old.rows[0]?.image_public_id);
}

async function updateProduct(client, req, sku, f, { partial }) {
  const existing = await client.query('SELECT id, stock_on_hand FROM products WHERE sku = $1 AND archived_at IS NULL FOR UPDATE', [sku]);
  if (!existing.rows.length) return { status: 404, body: { success: false, message: partial ? 'Item not found' : 'Item not found for update' } };
  const id = existing.rows[0].id;

  if (f.barcode) {
    const dup = await client.query('SELECT sku FROM products WHERE (barcode = $1 OR sku = $1) AND id <> $2', [f.barcode, id]);
    if (dup.rows.length) return { status: 409, body: { success: false, message: 'This barcode is already assigned to another product.' } };
  }
  if (f.name) {
    const dup = await client.query('SELECT sku FROM products WHERE id <> $1 AND lower(trim(name)) = lower(trim($2)) LIMIT 1', [id, f.name]);
    if (dup.rows.length) {
      return { status: 409, body: { success: false, message: `A product named "${f.name}" already exists (SKU ${dup.rows[0].sku}). Choose a different name, or edit that product instead.` } };
    }
  }
  const catId = f.category ? await categoryId(client, f.category) : null;
  const expirable = f.expirable === undefined ? null : f.expirable;
  await client.query(`
    UPDATE products SET
      name          = COALESCE($2, name),
      description   = CASE WHEN $14 THEN COALESCE($3, description) ELSE $3 END,
      category_id   = COALESCE($4, category_id),
      selling_price = COALESCE($5, selling_price),
      cost_price    = COALESCE($6, cost_price),
      supplier_id   = CASE WHEN $14 THEN COALESCE($7, supplier_id) ELSE $7 END,
      uom           = COALESCE($8, uom),
      units_per_uom = COALESCE($9, units_per_uom),
      is_expirable  = COALESCE($10, is_expirable),
      expires_on    = CASE WHEN COALESCE($10, is_expirable) THEN COALESCE($11, CASE WHEN $14 THEN expires_on END) ELSE NULL END,
      reorder_level = COALESCE($12, reorder_level),
      barcode       = COALESCE($13, barcode)
    WHERE id = $1`,
    [id, f.name || null, f.description, catId, f.unitPrice, f.costPrice, f.supplierId, f.uom,
      f.unitsPerUom ? Math.max(1, Math.round(f.unitsPerUom)) : null, expirable, f.expiresOn, f.reorderLevel, f.barcode, partial]);

  // PUT may send a new total quantity: record the difference as an adjustment.
  let previous = Number(existing.rows[0].stock_on_hand);
  let current = previous;
  if (partial && req.body.quantity !== undefined && req.body.quantity !== '' && req.body.quantity !== null) {
    const target = Math.max(0, Number(req.body.quantity) || 0);
    if (target !== previous) {
      ({ current } = await moveStock(client, { productId: id, type: 'adjust', change: target - previous, reason: 'Quantity edited', staffId: actorId(req) }));
    }
  }
  await saveImage(client, id, req.file, f.image);
  const product = (await getProduct(client, sku)).rows[0];
  return { status: 200, body: { success: true, message: 'Item updated successfully', product }, previous, current };
}

// POST /api/inventory  (create, or update when isUpdate=true)
router.post('/', optionalVerifyToken, requireInventoryWrite, upload.single('image'), async (req, res) => {
  const f = readForm(req.body);
  const isUpdate = req.body.isUpdate === 'true' || req.body.isUpdate === true;
  if (!f.name || !f.category) {
    return res.status(400).json({ success: false, message: 'Product name and category are required' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (isUpdate) {
      if (!req.body.sku) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'SKU is required for updates' });
      }
      const out = await updateProduct(client, req, req.body.sku, f, { partial: false });
      if (out.status !== 200) { await client.query('ROLLBACK'); return res.status(out.status).json(out.body); }
      await client.query('COMMIT');
      logActivity(req, 'Product details updated', req.body.sku);
      broadcastInventoryUpdate({
        action: 'PRODUCT_UPDATED', sku: req.body.sku, product: out.body.product, previousQuantity: out.previous,
        newQuantity: out.current, adjustmentQuantity: 0, adjustmentType: 'DETAILS', updatedBy: getActorInfo(req),
      });
      return res.json(out.body);
    }

    const dup = await client.query(
      'SELECT sku, archived_at IS NULL AS is_active FROM products WHERE lower(trim(name)) = lower(trim($1)) LIMIT 1', [f.name]);
    if (dup.rows.length) {
      await client.query('ROLLBACK');
      const e = dup.rows[0];
      return res.status(409).json({
        success: false,
        message: e.is_active
          ? `A product named "${f.name}" already exists (SKU ${e.sku}). Use Edit or Add Stock instead of creating a new one.`
          : `A product named "${f.name}" already exists but is archived (SKU ${e.sku}). Restore it instead of creating a new one.`,
      });
    }
    if (f.barcode) {
      const b = await client.query('SELECT 1 FROM products WHERE barcode = $1 OR sku = $1', [f.barcode]);
      if (b.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, message: 'This barcode is already assigned to another product.' });
      }
    }
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('inventory_sku_generation'))`);
    let sku = await generateSku(f.category, client);
    for (let i = 0; i < 10; i += 1) {
      const taken = await client.query('SELECT 1 FROM products WHERE sku = $1 OR barcode = $1', [sku]);
      if (!taken.rows.length) break;
      const m = sku.match(/^(.*-)(\d{6})$/);
      sku = `${m[1]}${String(Number(m[2]) + 1).padStart(6, '0')}`;
    }
    const catId = await categoryId(client, f.category);
    const created = await client.query(`
      INSERT INTO products (sku, barcode, name, description, category_id, supplier_id, uom, units_per_uom,
                            cost_price, selling_price, reorder_level, is_expirable, expires_on)
      VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'Piece'), $8, $9, $10, $11, $12, $13)
      RETURNING id`,
      [sku, f.barcode, f.name, f.description, catId, f.supplierId, f.uom,
        f.unitsPerUom ? Math.max(1, Math.round(f.unitsPerUom)) : 1, f.costPrice, f.unitPrice || 0,
        f.reorderLevel || 0, Boolean(f.expirable), f.expirable ? f.expiresOn : null]);
    const id = created.rows[0].id;
    if (f.quantity > 0) {
      await moveStock(client, { productId: id, type: 'in', change: f.quantity, reason: 'Opening stock', staffId: actorId(req) });
    }
    await saveImage(client, id, req.file, f.image);
    const product = (await getProduct(client, sku)).rows[0];
    await client.query('COMMIT');
    logActivity(req, 'Product created', sku);
    broadcastInventoryCreated({ sku, product, updatedBy: getActorInfo(req) });
    return res.status(201).json({ success: true, message: 'Item created successfully', product });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error in inventory POST:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to process item' });
  } finally {
    client.release();
  }
});

// PUT /api/inventory/:sku  (only the fields sent are changed)
router.put('/:sku', optionalVerifyToken, requireInventoryWrite, upload.single('image'), async (req, res) => {
  const { sku } = req.params;
  const f = readForm(req.body);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await updateProduct(client, req, sku, f, { partial: true });
    if (out.status !== 200) { await client.query('ROLLBACK'); return res.status(out.status).json(out.body); }
    await client.query('COMMIT');
    broadcastInventoryUpdate({
      action: out.current !== out.previous ? 'STOCK_ADJUSTED' : 'PRODUCT_UPDATED', sku, product: out.body.product,
      previousQuantity: out.previous, newQuantity: out.current, adjustmentQuantity: out.current - out.previous,
      adjustmentType: out.current === out.previous ? 'DETAILS' : (out.current > out.previous ? 'ADD' : 'REMOVE'),
      updatedBy: getActorInfo(req),
    });
    return res.json(out.body);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error updating inventory item:', sku, error.message);
    return res.status(500).json({ success: false, message: 'Failed to update item' });
  } finally {
    client.release();
  }
});

// DELETE /api/inventory/:sku  -> archive
router.delete('/:sku', optionalVerifyToken, requireInventoryWrite, async (req, res) => {
  const { sku } = req.params;
  try {
    const { rows } = await pool.query('SELECT sku, name, archived_at FROM products WHERE sku = $1', [sku]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Item not found' });
    if (rows[0].archived_at) return res.json({ success: true, alreadyArchived: true, message: 'Item is already archived' });
    await pool.query('UPDATE products SET archived_at = now() WHERE sku = $1', [sku]);
    await pool.query('DELETE FROM shop_listings WHERE product_id = (SELECT id FROM products WHERE sku = $1)', [sku]);
    logActivity(req, 'Product archived', sku);
    broadcastInventoryArchived({ sku, product: { sku, name: rows[0].name }, updatedBy: getActorInfo(req) });
    return res.json({ success: true, archived: true, message: 'Item archived successfully', product: { sku, name: rows[0].name } });
  } catch (error) {
    console.error('Error archiving inventory item:', sku, error.message);
    return res.status(500).json({ success: false, message: 'Failed to archive item' });
  }
});

// PATCH /api/inventory/:sku/restore
router.patch('/:sku/restore', optionalVerifyToken, requireInventoryWrite, async (req, res) => {
  const { sku } = req.params;
  try {
    const { rows } = await pool.query('SELECT id, name FROM products WHERE sku = $1', [sku]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Item not found' });
    const conflict = await pool.query(
      `SELECT sku FROM products WHERE id <> $1 AND archived_at IS NULL AND lower(trim(name)) = lower(trim($2)) LIMIT 1`,
      [rows[0].id, rows[0].name]);
    if (conflict.rows.length) {
      return res.status(409).json({
        success: false,
        message: `Can't restore "${rows[0].name}" -- an active product with the same name already exists (SKU ${conflict.rows[0].sku}). Rename one of them first.`,
      });
    }
    await pool.query('UPDATE products SET archived_at = NULL WHERE id = $1', [rows[0].id]);
    logActivity(req, 'Product restored', sku);
    broadcastInventoryRestored({ sku, product: { sku, name: rows[0].name }, updatedBy: getActorInfo(req) });
    return res.json({ success: true, message: 'Item restored successfully' });
  } catch (error) {
    console.error('Error restoring inventory item:', sku, error.message);
    return res.status(500).json({ success: false, message: 'Failed to restore item' });
  }
});

// DELETE /api/inventory/:sku/permanent  (archived products with no history only)
router.delete('/:sku/permanent', optionalVerifyToken, requireInventoryWrite, async (req, res) => {
  const { sku } = req.params;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT id, name, archived_at, image_public_id FROM products WHERE sku = $1', [sku]);
    if (!rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Item not found' }); }
    if (!rows[0].archived_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Only archived items can be permanently deleted. Archive it first.' });
    }
    await client.query('DELETE FROM stock_movements WHERE product_id = $1 AND order_id IS NULL AND supplier_order_id IS NULL', [rows[0].id]);
    await client.query('DELETE FROM cart_items WHERE product_id = $1', [rows[0].id]);
    await client.query('DELETE FROM products WHERE id = $1', [rows[0].id]);
    await client.query('COMMIT');
    removeImage(rows[0].image_public_id);
    broadcastInventoryArchived({ sku, product: { sku, name: rows[0].name }, deleted: true, updatedBy: getActorInfo(req) });
    return res.json({ success: true, message: 'Item permanently deleted' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23503') {
      return res.status(409).json({ success: false, message: 'This product can\'t be permanently deleted because it has order history. Keep it archived instead.' });
    }
    console.error('Error deleting inventory item:', sku, error.message);
    return res.status(500).json({ success: false, message: 'Failed to permanently delete item' });
  } finally {
    client.release();
  }
});

module.exports = router;
