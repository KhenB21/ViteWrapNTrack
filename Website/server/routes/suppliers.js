// Suppliers (mounted at /api/suppliers). "Deleting" a supplier archives it, as before.
const express = require('express');
const pool = require('../config/db');
const multer = require('multer');
const verifyJwt = require('../middleware/verifyJwt');
const requireRole = require('../middleware/requireRole');

const upload = multer();
const router = express.Router();
const STAFF_SUPPLIER_ROLES = ['admin', 'sales_manager', 'business_developer', 'assistant_sales'];

const isValidEmail = (value) => !value || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const isValidPhilippineMobile = (value) => {
  if (!value) return false;
  const phone = String(value).replace(/[^\d+]/g, '');
  return /^09\d{9}$/.test(phone) || /^\+639\d{9}$/.test(phone) || /^639\d{9}$/.test(phone);
};

// New columns -> the field names the web app uses.
const mapSupplier = (s) => ({
  supplier_id: s.id,
  name: s.company_name,
  contact_person: s.contact_person,
  telephone: s.telephone || s.mobile,
  cellphone: s.mobile || s.telephone,
  email_address: s.email,
  description: s.description,
  province: s.province,
  city_municipality: s.city,
  barangay: s.barangay || '',
  street_address: s.street,
  zip_code: s.postal_code,
  status: s.archived_at ? 'inactive' : 'active',
  product_count: Number(s.product_count || 0),
  pending_order_count: Number(s.pending_order_count || 0),
  created_at: s.created_at,
  updated_at: s.updated_at,
});

router.use(verifyJwt());
router.use(requireRole(STAFF_SUPPLIER_ROLES));

router.get('/', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT s.*,
             (SELECT COUNT(*)::int FROM products p WHERE p.supplier_id = s.id) AS product_count,
             (SELECT COUNT(*)::int FROM supplier_orders so WHERE so.supplier_id = s.id AND so.archived_at IS NULL) AS pending_order_count
      FROM suppliers s
      WHERE s.archived_at IS NULL
      ORDER BY s.company_name`);
    res.json(result.rows.map(mapSupplier));
  } catch (error) {
    console.error('List suppliers:', error.message);
    res.status(500).json({ error: 'Failed to fetch suppliers' });
  }
});

router.get('/:supplier_id/products', async (req, res) => {
  try {
    const { supplier_id } = req.params;
    const found = await pool.query('SELECT 1 FROM suppliers WHERE id = $1', [supplier_id]);
    if (!found.rows.length) return res.status(404).json({ error: 'Supplier not found' });
    const result = await pool.query(`
      SELECT p.sku, p.name, c.name AS category, p.stock_on_hand AS quantity, p.selling_price AS unit_price,
             p.description, p.image_url, NULL AS image_data
      FROM products p JOIN categories c ON c.id = p.category_id
      WHERE p.supplier_id = $1 ORDER BY p.name`, [supplier_id]);
    res.json(result.rows);
  } catch (error) {
    console.error('Supplier products:', error.message);
    res.status(500).json({ error: 'Failed to fetch supplier products' });
  }
});

router.get('/:supplier_id', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM suppliers WHERE id = $1 AND archived_at IS NULL', [req.params.supplier_id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Supplier not found' });
    res.json(mapSupplier(result.rows[0]));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch supplier' });
  }
});

function readBody(body = {}) {
  const v = (k) => (typeof body[k] === 'string' ? body[k].trim() : body[k]) || '';
  return {
    name: v('name'), contact_person: v('contact_person'), telephone: v('telephone'), cellphone: v('cellphone'),
    email_address: v('email_address'), description: v('description'), province: v('province'),
    city_municipality: v('city_municipality'), barangay: v('barangay'), street_address: v('street_address'), zip_code: v('zip_code'),
  };
}
function validate(b) {
  if (!b.name || !b.contact_person || !b.email_address || !b.cellphone) {
    return { error: 'Missing required fields', required: ['name', 'contact_person', 'email_address', 'cellphone'] };
  }
  if (!isValidEmail(b.email_address)) return { error: 'Invalid email address' };
  if (!isValidPhilippineMobile(b.cellphone)) return { error: 'Cellphone must use Philippine format (+63 or 09)' };
  if (b.description && b.description.length > 500) return { error: 'Description must be 500 characters or fewer' };
  return null;
}
async function duplicateExists(b, exceptId = 0) {
  const { rows } = await pool.query(`
    SELECT 1 FROM suppliers
    WHERE id <> $3 AND archived_at IS NULL
      AND (lower(email) = lower($1)
           OR regexp_replace(COALESCE(mobile, telephone, ''), '[^0-9]', '', 'g') = regexp_replace($2, '[^0-9]', '', 'g'))
    LIMIT 1`, [b.email_address, b.cellphone, exceptId]);
  return rows.length > 0;
}
const values = (b) => [b.name, b.contact_person || null, b.email_address, b.cellphone || null, b.telephone || null,
  b.street_address || null, b.barangay || null, b.city_municipality || null, b.province || null, b.zip_code || null, b.description || null];

router.post('/', upload.single('image'), async (req, res) => {
  const b = readBody(req.body);
  const problem = validate(b);
  if (problem) return res.status(400).json(problem);
  try {
    if (await duplicateExists(b)) return res.status(400).json({ error: 'A supplier with the same email or cellphone already exists' });
    const result = await pool.query(`
      INSERT INTO suppliers (company_name, contact_person, email, mobile, telephone, street, barangay, city, province, postal_code, description)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`, values(b));
    res.status(201).json(mapSupplier(result.rows[0]));
  } catch (error) {
    console.error('Create supplier:', error.message);
    res.status(500).json({ error: 'Failed to create supplier' });
  }
});

router.put('/:supplier_id', upload.single('image'), async (req, res) => {
  const b = readBody(req.body);
  const problem = validate(b);
  if (problem) return res.status(400).json(problem);
  try {
    if (await duplicateExists(b, req.params.supplier_id)) return res.status(400).json({ error: 'A supplier with the same email or cellphone already exists' });
    const result = await pool.query(`
      UPDATE suppliers SET company_name = $1, contact_person = $2, email = $3, mobile = $4, telephone = $5, street = $6,
             barangay = $7, city = $8, province = $9, postal_code = $10, description = $11
      WHERE id = $12 RETURNING *`, [...values(b), req.params.supplier_id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Supplier not found' });
    res.json(mapSupplier(result.rows[0]));
  } catch (error) {
    console.error('Update supplier:', error.message);
    res.status(500).json({ error: 'Failed to update supplier' });
  }
});

router.delete('/:supplier_id', async (req, res) => {
  try {
    const result = await pool.query('UPDATE suppliers SET archived_at = now() WHERE id = $1 RETURNING *', [req.params.supplier_id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Supplier not found' });
    res.json({ message: 'Supplier deactivated successfully', supplier: mapSupplier(result.rows[0]) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete supplier' });
  }
});

module.exports = router;
