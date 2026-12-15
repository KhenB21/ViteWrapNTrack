const express = require('express');
const router = express.Router();
const multer = require('multer');
const pool = require('../config/db');
const { createLogin, setPassword, setEmail, deleteLogin } = require('../services/supabaseAuth');
const { uploadImage, removeImage } = require('../services/images');
const verifyJwt = require('../middleware/verifyJwt')();
const requireRole = require('../middleware/requireRole');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
  fileFilter: (req, file, cb) => {
    const allowed = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error('Only PNG, JPG, JPEG, or WEBP images are allowed'), false);
    }
    cb(null, true);
  }
});

const VALID_ROLES = ['admin', 'business_developer', 'creatives', 'sales_manager', 'assistant_sales', 'packer'];

const deriveName = (first_name, last_name, fallbackName) => {
  const combined = [first_name, last_name].filter(Boolean).join(' ').trim();
  return combined || (fallbackName || '').trim();
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Apply admin-only access to all routes
router.use(verifyJwt, requireRole(['admin']));

// Old "users" fields from the staff table. name = first + last name.
const STAFF_FIELDS = `
  s.id::int AS user_id,
  TRIM(CONCAT_WS(' ', s.first_name, NULLIF(s.last_name, '-'))) AS name,
  s.first_name, NULLIF(s.last_name, '-') AS last_name, s.username, s.email,
  s.phone AS phone_number, s.department, s.address, s.notes, r.code AS role,
  s.is_active, (s.archived_at IS NOT NULL) AS is_archived, s.archived_at,
  s.last_login_at AS last_login, s.avatar_url, NULL AS profile_picture_data,
  s.created_at, s.updated_at`;
const staffById = (id) => pool.query(
  `SELECT ${STAFF_FIELDS} FROM staff s JOIN roles r ON r.id = s.role_id WHERE s.id = $1`, [id]);

const splitName = (first, last, name) => {
  if (first || last) return { first: (first || '').trim() || 'Staff', last: (last || '').trim() || '-' };
  const parts = String(name || '').trim().split(/\s+/);
  return { first: parts[0] || 'Staff', last: parts.slice(1).join(' ') || '-' };
};

router.get('/users', async (req, res) => {
  try {
    const { includeArchived = 'false', search = '', role = '', status = '' } = req.query;
    const where = ['1=1'];
    const params = [];
    if (String(includeArchived) === 'false') where.push('s.archived_at IS NULL');
    if (search) {
      params.push(`%${search}%`);
      where.push(`(CONCAT_WS(' ', s.first_name, s.last_name) ILIKE $${params.length} OR s.username ILIKE $${params.length} OR s.email ILIKE $${params.length})`);
    }
    if (role) { params.push(role); where.push(`r.code = $${params.length}`); }
    if (status === 'active') where.push('s.is_active');
    else if (status === 'inactive') where.push('NOT s.is_active');
    const result = await pool.query(
      `SELECT ${STAFF_FIELDS} FROM staff s JOIN roles r ON r.id = s.role_id
       WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC`, params);
    res.json({ success: true, users: result.rows, total: result.rows.length });
  } catch (error) {
    console.error('Error fetching users:', error.message);
    res.status(500).json({ success: false, message: 'Failed to fetch users' });
  }
});

router.get('/users/:id', async (req, res) => {
  try {
    const result = await staffById(req.params.id);
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, user: result.rows[0] });
  } catch (error) {
    console.error('Error fetching user:', error.message);
    res.status(500).json({ success: false, message: 'Failed to fetch user' });
  }
});

router.post('/users', upload.single('profilePicture'), async (req, res) => {
  const { name, first_name, last_name, username, email, phone_number, department, address, notes, password, role } = req.body;
  const resolvedName = deriveName(first_name, last_name, name);
  if (!resolvedName || !email || !password || !role) {
    return res.status(400).json({ success: false, message: 'Name, email, password, and role are required' });
  }
  if (!EMAIL_REGEX.test(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address' });
  if (!VALID_ROLES.includes(role)) return res.status(400).json({ success: false, message: 'Invalid role' });

  // The login name: the username if given, otherwise the full name (as before).
  const loginName = (username && username.trim()) || resolvedName;
  let authUserId = null;
  try {
    if ((await pool.query('SELECT 1 FROM staff WHERE lower(email) = lower($1)', [email])).rows.length) {
      return res.status(400).json({ success: false, message: 'Email already exists' });
    }
    if ((await pool.query('SELECT 1 FROM staff WHERE lower(username) = lower($1)', [loginName])).rows.length) {
      return res.status(400).json({ success: false, message: 'Username already exists' });
    }
    authUserId = await createLogin(email, password, { confirmed: true });
    const avatar = req.file ? await uploadImage(req.file.buffer, 'avatars') : null;
    const { first, last } = splitName(first_name, last_name, resolvedName);
    const created = await pool.query(
      `INSERT INTO staff (auth_user_id, role_id, first_name, last_name, username, email, phone, department, address, notes, avatar_url, avatar_public_id)
       VALUES ($1, (SELECT id FROM roles WHERE code = $2), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [authUserId, role, first, last, loginName, email, phone_number || null, department || null, address || null, notes || null,
        avatar?.url || null, avatar?.public_id || null]);
    const user = (await staffById(created.rows[0].id)).rows[0];
    res.status(201).json({ success: true, message: 'User created successfully', user });
  } catch (error) {
    if (authUserId) deleteLogin(authUserId).catch(() => {});
    if (error.code === 'EMAIL_TAKEN') return res.status(400).json({ success: false, message: 'Email already exists' });
    if (error.code === 'WEAK_PASSWORD') return res.status(400).json({ success: false, message: error.message });
    console.error('Error creating user:', error.message);
    res.status(500).json({ success: false, message: 'Failed to create user' });
  }
});

router.put('/users/:id', upload.single('profilePicture'), async (req, res) => {
  const { id } = req.params;
  const { name, first_name, last_name, username, email, phone_number, department, address, notes, role, is_active } = req.body;
  try {
    const existing = await pool.query('SELECT email, auth_user_id, avatar_public_id FROM staff WHERE id = $1', [id]);
    if (!existing.rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    if (email && !EMAIL_REGEX.test(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address' });
    if (email && (await pool.query('SELECT 1 FROM staff WHERE lower(email) = lower($1) AND id <> $2', [email, id])).rows.length) {
      return res.status(400).json({ success: false, message: 'Email already exists' });
    }
    if (username && username.trim() && (await pool.query('SELECT 1 FROM staff WHERE lower(username) = lower($1) AND id <> $2', [username.trim(), id])).rows.length) {
      return res.status(400).json({ success: false, message: 'Username already exists' });
    }
    if (role && !VALID_ROLES.includes(role)) return res.status(400).json({ success: false, message: 'Invalid role' });

    const sets = [];
    const vals = [];
    const add = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };
    if (first_name !== undefined || last_name !== undefined || name) {
      const { first, last } = splitName(first_name, last_name, name);
      if (first_name !== undefined || name) add('first_name', first);
      if (last_name !== undefined || name) add('last_name', last);
    }
    if (username !== undefined && username.trim()) add('username', username.trim());
    if (email) add('email', email);
    if (phone_number !== undefined) add('phone', phone_number || null);
    if (department !== undefined) add('department', department || null);
    if (address !== undefined) add('address', address || null);
    if (notes !== undefined) add('notes', notes || null);
    if (role) { vals.push(role); sets.push(`role_id = (SELECT id FROM roles WHERE code = $${vals.length})`); }
    if (is_active !== undefined) add('is_active', is_active === 'true' || is_active === true);
    let newAvatar = null;
    if (req.file) {
      newAvatar = await uploadImage(req.file.buffer, 'avatars');
      add('avatar_url', newAvatar.url);
      add('avatar_public_id', newAvatar.public_id);
    }
    if (!sets.length) return res.status(400).json({ success: false, message: 'No fields to update' });

    if (email && email.toLowerCase() !== existing.rows[0].email.toLowerCase() && existing.rows[0].auth_user_id) {
      await setEmail(existing.rows[0].auth_user_id, email);
    }
    vals.push(id);
    await pool.query(`UPDATE staff SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    if (newAvatar) removeImage(existing.rows[0].avatar_public_id);
    const user = (await staffById(id)).rows[0];
    res.json({ success: true, message: 'User updated successfully', user });
  } catch (error) {
    console.error('Error updating user:', error.message);
    res.status(500).json({ success: false, message: 'Failed to update user' });
  }
});

router.put('/users/:id/password', async (req, res) => {
  const { password } = req.body;
  if (!password) return res.status(400).json({ success: false, message: 'Password is required' });
  try {
    const { rows } = await pool.query('SELECT auth_user_id FROM staff WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    if (!rows[0].auth_user_id) return res.status(400).json({ success: false, message: 'This account has no login yet' });
    await setPassword(rows[0].auth_user_id, password);
    res.json({ success: true, message: 'Password updated successfully' });
  } catch (error) {
    console.error('Error updating password:', error.message);
    res.status(500).json({ success: false, message: 'Failed to update password' });
  }
});

router.put('/users/:id/archive', async (req, res) => {
  try {
    if (Number(req.params.id) === Number(req.user.user_id)) {
      return res.status(400).json({ success: false, message: 'You cannot archive your own account' });
    }
    const { rows } = await pool.query(
      `UPDATE staff SET archived_at = now(), is_active = false WHERE id = $1
       RETURNING TRIM(CONCAT_WS(' ', first_name, NULLIF(last_name, '-'))) AS name`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, message: `User ${rows[0].name} has been archived successfully` });
  } catch (error) {
    console.error('Error archiving user:', error.message);
    res.status(500).json({ success: false, message: 'Failed to archive user' });
  }
});

router.put('/users/:id/restore', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE staff SET archived_at = NULL, is_active = true WHERE id = $1 AND archived_at IS NOT NULL
       RETURNING TRIM(CONCAT_WS(' ', first_name, NULLIF(last_name, '-'))) AS name`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found or not archived' });
    res.json({ success: true, message: `User ${rows[0].name} has been restored successfully` });
  } catch (error) {
    console.error('Error restoring user:', error.message);
    res.status(500).json({ success: false, message: 'Failed to restore user' });
  }
});

router.get('/roles', async (req, res) => {
  try {
    const roles = [
      { value: 'admin', label: 'Admin', description: 'Full system access' },
      { value: 'business_developer', label: 'Business Developer', description: 'Business development focus' },
      { value: 'creatives', label: 'Creatives', description: 'Design and creative focus' },
      { value: 'sales_manager', label: 'Sales Manager', description: 'Sales team management' },
      { value: 'assistant_sales', label: 'Assistant Sales', description: 'Sales support role' },
      { value: 'packer', label: 'Packer', description: 'Read-only operational role' }
    ];
    
    res.json({
      success: true,
      roles
    });
  } catch (error) {
    console.error('Error fetching roles:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch roles'
    });
  }
});

// GET /api/account-management/users-check-availability - Live duplicate check for email/username
router.get('/users-check-availability', async (req, res) => {
  try {
    const { email, username, excludeId } = req.query;
    const exclude = Number(excludeId) || 0;
    const result = { emailTaken: false, usernameTaken: false };
    if (email) {
      result.emailTaken = (await pool.query('SELECT 1 FROM staff WHERE lower(email) = lower($1) AND id <> $2', [email, exclude])).rows.length > 0;
    }
    if (username && username.trim()) {
      result.usernameTaken = (await pool.query('SELECT 1 FROM staff WHERE lower(username) = lower($1) AND id <> $2', [username.trim(), exclude])).rows.length > 0;
    }
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to check availability' });
  }
});

// What a role may do (from role_permissions).
router.get('/roles/:role/permissions', async (req, res) => {
  const { role } = req.params;
  if (!VALID_ROLES.includes(role)) return res.status(400).json({ success: false, message: 'Invalid role' });
  try {
    const result = await pool.query(
      `SELECT p.id AS feature_id, p.code AS name, p.description
       FROM roles r JOIN role_permissions rp ON rp.role_id = r.id JOIN permissions p ON p.id = rp.permission_id
       WHERE r.code = $1 ORDER BY p.code`, [role]);
    res.json({ success: true, role, permissions: result.rows });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch role permissions' });
  }
});

module.exports = router;
