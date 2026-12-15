// Staff account routes that used to live in index.js:
//   /api/auth/register, /api/auth/verify, /api/auth/resend-code      (staff sign-up + email check)
//   /api/user/details, /api/user/profile-picture, /api/user/change-password  (my account)
//   /api/users (list / edit / delete, admin only)
//   /api/auth/forgot-password, /verify-reset-code, /reset-password   (staff AND customers)
// Passwords are kept by Supabase Auth; the staff table keeps the profile.
const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const pool = require('../config/db');
const authMessages = require('../utils/authMessages');
const L = require('../db/legacy');
const { checkPassword, createLogin, setPassword, setEmail, confirmEmail, deleteLogin } = require('../services/supabaseAuth');
const { issueCode, checkCode } = require('../services/codes');
const { sendEmail } = require('../services/mailer');
const { uploadImage, removeImage } = require('../services/images');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const VALID_ROLES = ['business_developer', 'creatives', 'admin', 'sales_manager', 'assistant_sales', 'packer'];

function readToken(req) {
  const header = req.headers.authorization || '';
  const token = header.split(' ')[1];
  if (!token) return null;
  try { return jwt.verify(token, process.env.JWT_SECRET); } catch (_) { return null; }
}
function verifyToken(req, res, next) {
  if (!req.headers.authorization) return res.status(401).json({ success: false, message: 'No token provided' });
  req.user = readToken(req);
  if (!req.user) return res.status(401).json({ success: false, message: 'Invalid token' });
  next();
}
const requireAdmin = (req, res, next) => (req.user?.role === 'admin'
  ? next() : res.status(403).json({ success: false, message: 'Forbidden: Admin access required' }));

const splitName = (full) => {
  const parts = String(full || '').trim().split(/\s+/);
  return { first: parts[0] || 'Staff', last: parts.slice(1).join(' ') || '-' };
};
const userRow = (id) => pool.query(`SELECT u.* FROM ${L.users} u WHERE u.user_id = $1`, [id]);
const codeEmail = (name, code, what) => ({
  text: `Hello ${name},\n\nYour ${what} code is: ${code}\n\nThis code will expire in 15 minutes.\n\nIf you did not request this, please ignore this email.\n\nThanks,\nThe Wrap N' Track Team`,
  html: `<p>Hello ${name},</p><p>Your ${what} code is: <strong>${code}</strong></p><p>This code will expire in 15 minutes.</p><p>If you did not request this, please ignore this email.</p><p>Thanks,<br/>The Wrap N' Track Team</p>`,
});

// ---- Staff sign-up ------------------------------------------------------------

router.post('/auth/register', upload.single('profilePicture'), async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim();
  const password = String(req.body?.password || '');
  const role = String(req.body?.role || '').toLowerCase();

  if (!name) return res.status(400).json({ success: false, field: 'name', message: 'Please enter your name.' });
  if (!email) return res.status(400).json({ success: false, field: 'email', message: 'Please enter your email address.' });
  if (!authMessages.EMAIL_REGEX.test(email)) return res.status(400).json({ success: false, field: 'email', message: 'Please enter a valid email address (e.g. name@example.com).' });
  if (!password) return res.status(400).json({ success: false, field: 'password', message: 'Please enter a password.' });
  if (!authMessages.PASSWORD_PATTERN.test(password)) return res.status(400).json({ success: false, field: 'password', message: authMessages.PASSWORD_RULE });
  if (!role) return res.status(400).json({ success: false, field: 'role', message: 'Please select a role.' });
  if (!VALID_ROLES.includes(role)) return res.status(400).json({ success: false, field: 'role', message: 'Invalid role selected' });
  // Anyone can open the sign-up page, so only a signed-in admin may create another admin.
  if (role === 'admin' && readToken(req)?.role !== 'admin') {
    return res.status(403).json({ success: false, field: 'role', message: 'Only an admin can create an Admin account.' });
  }

  let authUserId = null;
  try {
    const taken = await pool.query(
      'SELECT 1 FROM staff WHERE lower(email) = lower($1) OR lower(username) = lower($2)', [email, name]);
    if (taken.rows.length) return res.status(409).json({ success: false, field: 'email', message: authMessages.EMAIL_TAKEN });

    authUserId = await createLogin(email, password, { confirmed: false });
    const avatar = req.file ? await uploadImage(req.file.buffer, 'avatars') : null;
    const { first, last } = splitName(name);
    const created = await pool.query(
      `INSERT INTO staff (auth_user_id, role_id, first_name, last_name, username, email, avatar_url, avatar_public_id)
       VALUES ($1, (SELECT id FROM roles WHERE code = $2), $3, $4, $5, $6, $7, $8) RETURNING id::int AS user_id`,
      [authUserId, role, first, last, name, email, avatar?.url || null, avatar?.public_id || null]);
    const userId = created.rows[0].user_id;

    const code = await issueCode(email, 'email_verify');
    sendEmail({ to: email, subject: "Your Email Verification Code for Wrap N' Track", ...codeEmail(name, code, 'email verification') })
      .catch((e) => console.error('verification email failed:', e.message));

    const token = jwt.sign({ user_id: userId, name, role }, process.env.JWT_SECRET, { expiresIn: '24h' });
    return res.status(201).json({
      success: true, token,
      user: { user_id: userId, name, email, role, avatar_url: avatar?.url || null, profile_picture_data: null },
    });
  } catch (error) {
    if (authUserId) deleteLogin(authUserId).catch(() => {});
    if (error.code === 'EMAIL_TAKEN' || error.code === '23505') {
      return res.status(409).json({ success: false, field: 'email', message: authMessages.EMAIL_TAKEN });
    }
    if (error.code === 'WEAK_PASSWORD') return res.status(400).json({ success: false, field: 'password', message: authMessages.PASSWORD_RULE });
    console.error('Registration error:', error.message);
    return res.status(500).json({ success: false, message: 'We couldn\'t create the account because of a problem on our side. Please try again in a moment.' });
  }
});

router.post('/auth/verify', async (req, res) => {
  const { email, code } = req.body || {};
  if (!email || !code) return res.status(400).json({ success: false, message: 'Email and verification code are required.' });
  try {
    const { rows } = await pool.query('SELECT auth_user_id FROM staff WHERE lower(email) = lower($1)', [email]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found.' });
    const result = await checkCode(email, 'email_verify', code);
    if (result === 'wrong' || result === 'missing') return res.status(400).json({ success: false, message: 'Invalid verification code.' });
    if (result === 'expired') return res.status(400).json({ success: false, message: 'Verification code has expired.' });
    await confirmEmail(rows[0].auth_user_id);
    return res.json({ success: true, message: 'Email successfully verified.' });
  } catch (error) {
    console.error('Email verification error:', error.message);
    return res.status(500).json({ success: false, message: 'Internal server error during email verification.' });
  }
});

router.post('/auth/resend-code', async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ success: false, message: 'Email is required.' });
  try {
    const { rows } = await pool.query('SELECT username FROM staff WHERE lower(email) = lower($1)', [email]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found.' });
    const code = await issueCode(email, 'email_verify');
    await sendEmail({ to: email, subject: "Your Email Verification Code for Wrap N' Track", ...codeEmail(rows[0].username, code, 'email verification') });
    return res.json({ success: true, message: 'New verification code sent to your email.' });
  } catch (error) {
    console.error('Resend code error:', error.message);
    return res.status(500).json({ success: false, message: 'Internal server error while resending code.' });
  }
});

// ---- My account -----------------------------------------------------------------

router.get('/user/details', verifyToken, async (req, res) => {
  try {
    const { rows } = await userRow(req.user.user_id);
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    const u = rows[0];
    return res.json({
      user_id: u.user_id, name: u.name, email: u.email, role: u.role, created_at: u.created_at,
      last_login: u.last_login_at, is_email_verified: true, is_active: u.is_active,
      avatar_url: u.avatar_url, profile_picture_data: null,
      first_name: u.first_name, last_name: u.last_name, phone: u.phone,
    });
  } catch (error) {
    console.error('User details error:', error.message);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

router.post('/user/profile-picture', verifyToken, upload.single('profilePicture'), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
  try {
    const uploaded = await uploadImage(req.file.buffer, 'avatars');
    const old = await pool.query(
      `UPDATE staff s SET avatar_url = $1, avatar_public_id = $2 FROM staff prev
       WHERE s.id = $3 AND prev.id = s.id RETURNING prev.avatar_public_id`, [uploaded.url, uploaded.public_id, req.user.user_id]);
    removeImage(old.rows[0]?.avatar_public_id);
    return res.json({ success: true, avatar_url: uploaded.url, profile_picture_data: null });
  } catch (error) {
    console.error('Profile picture error:', error.message);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

router.delete('/user/profile-picture', verifyToken, async (req, res) => {
  try {
    const old = await pool.query(
      `UPDATE staff s SET avatar_url = NULL, avatar_public_id = NULL FROM staff prev
       WHERE s.id = $1 AND prev.id = s.id RETURNING prev.avatar_public_id`, [req.user.user_id]);
    removeImage(old.rows[0]?.avatar_public_id);
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

router.put('/user/change-password', verifyToken, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) return res.status(400).json({ success: false, message: 'Current password and new password are required' });
  if (newPassword.length < 8) return res.status(400).json({ success: false, message: 'New password must be at least 8 characters long' });
  try {
    const { rows } = await pool.query('SELECT email, auth_user_id FROM staff WHERE id = $1', [req.user.user_id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    const check = await checkPassword(rows[0].email, currentPassword);
    if (!check?.id) return res.status(400).json({ success: false, message: 'Current password is incorrect' });
    await setPassword(rows[0].auth_user_id, newPassword);
    return res.json({ success: true, message: 'Password changed successfully' });
  } catch (error) {
    console.error('Change password error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to change password' });
  }
});

// ---- Staff list (admin) ------------------------------------------------------------

router.get('/users', verifyToken, requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.user_id, u.name, u.email, u.role, u.created_at, u.avatar_url, NULL AS profile_picture_data,
              u.is_active, u.deleted_at
       FROM ${L.users} u WHERE u.is_active AND u.deleted_at IS NULL ORDER BY u.created_at DESC`);
    return res.json(rows);
  } catch (error) {
    console.error('List users error:', error.message);
    return res.status(500).json({ success: false, message: 'Internal server error while fetching users' });
  }
});

router.put('/users/:user_id', verifyToken, requireAdmin, async (req, res) => {
  const id = Number(req.params.user_id);
  const { name, email, role } = req.body || {};
  try {
    if (email) {
      const e = await pool.query('SELECT 1 FROM staff WHERE lower(email) = lower($1) AND id <> $2', [email, id]);
      if (e.rows.length) return res.status(400).json({ success: false, message: 'Email already registered' });
    }
    if (name) {
      const n = await pool.query('SELECT 1 FROM staff WHERE lower(username) = lower($1) AND id <> $2', [name, id]);
      if (n.rows.length) return res.status(400).json({ success: false, message: 'Name already taken' });
    }
    if (role && !VALID_ROLES.includes(String(role).toLowerCase())) return res.status(400).json({ success: false, message: 'Invalid role selected' });
    const before = await pool.query('SELECT email, auth_user_id FROM staff WHERE id = $1', [id]);
    if (!before.rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    if (email && email.toLowerCase() !== before.rows[0].email.toLowerCase() && before.rows[0].auth_user_id) {
      await setEmail(before.rows[0].auth_user_id, email);
    }
    await pool.query(
      `UPDATE staff SET username = COALESCE($1, username), email = COALESCE($2, email),
              role_id = COALESCE((SELECT id FROM roles WHERE code = lower($3)), role_id) WHERE id = $4`,
      [name || null, email || null, role || null, id]);
    return res.json({ success: true, message: 'User updated successfully' });
  } catch (error) {
    console.error('Update user error:', error.message);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

router.delete('/users/:user_id', verifyToken, requireAdmin, async (req, res) => {
  const id = Number(req.params.user_id);
  if (id === Number(req.user.user_id)) return res.status(400).json({ success: false, message: 'You cannot delete your own account' });
  try {
    const { rows } = await pool.query('DELETE FROM staff WHERE id = $1 RETURNING auth_user_id, avatar_public_id', [id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    deleteLogin(rows[0].auth_user_id).catch((e) => console.error('Supabase delete failed:', e.message));
    removeImage(rows[0].avatar_public_id);
    return res.json({ success: true, message: 'User deleted successfully' });
  } catch (error) {
    console.error('Delete user error:', error.message);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// ---- Forgot password (staff and customers) -------------------------------------------

async function findAccount(email) {
  const s = await pool.query('SELECT username AS name, auth_user_id FROM staff WHERE lower(email) = lower($1) AND archived_at IS NULL', [email]);
  if (s.rows.length) return s.rows[0];
  const c = await pool.query('SELECT full_name AS name, auth_user_id FROM customers WHERE lower(email) = lower($1) AND auth_user_id IS NOT NULL', [email]);
  return c.rows[0] || null;
}

router.post('/auth/forgot-password', async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ message: 'Email is required' });
  try {
    const account = await findAccount(email);
    if (account) {
      const code = await issueCode(email, 'password_reset');
      try {
        await sendEmail({ to: email, subject: "Your Password Reset Code for Wrap N' Track", ...codeEmail(account.name, code, 'password reset') });
      } catch (e) {
        console.error('Reset email failed:', e.message);
        return res.status(500).json({ message: 'Internal server error while sending reset code.' });
      }
    }
    return res.json({ message: 'If this email exists, instructions have been sent.' });
  } catch (error) {
    console.error('Forgot password error:', error.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.post('/auth/verify-reset-code', async (req, res) => {
  const { email, code } = req.body || {};
  if (!email || !code) return res.status(400).json({ message: 'Email and code are required' });
  try {
    const result = await checkCode(email, 'password_reset', code, { consume: false });
    if (result !== 'ok') return res.status(400).json({ message: 'Invalid or expired code' });
    return res.json({ message: 'Code verified' });
  } catch (error) {
    return res.status(500).json({ message: 'Server error' });
  }
});

router.post('/auth/reset-password', async (req, res) => {
  const { email, code, newPassword } = req.body || {};
  if (!email || !code || !newPassword) return res.status(400).json({ message: 'Email, code, and new password are required' });
  try {
    const account = await findAccount(email);
    if (!account?.auth_user_id) return res.status(400).json({ message: 'Invalid email or code' });
    const result = await checkCode(email, 'password_reset', code);
    if (result !== 'ok') return res.status(400).json({ message: 'Invalid or expired code' });
    await setPassword(account.auth_user_id, newPassword);
    return res.json({ message: 'Password reset successful' });
  } catch (error) {
    console.error('Reset password error:', error.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;
