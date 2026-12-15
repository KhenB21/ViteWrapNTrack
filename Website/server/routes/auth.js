// Customer sign-up / sign-in (mounted at /api/auth). Passwords live in Supabase Auth;
// the customers table keeps the profile. Staff sign-in is POST /api/auth/login in index.js.
const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../config/db');
const {
  EMAIL_REGEX, PASSWORD_PATTERN, PASSWORD_RULE, NO_ACCOUNT, INCORRECT_PASSWORD, EMAIL_TAKEN,
} = require('../utils/authMessages');
const { checkPassword, createLogin, setPassword, deleteLogin } = require('../services/supabaseAuth');
const { issueCode, checkCode } = require('../services/codes');
const { sendEmail } = require('../services/mailer');
const { getProfile } = require('../services/customers');

const router = express.Router();

const codeHtml = (title, code) => `
  <h1>${title}</h1>
  <p>Please use the following code to verify your email address:</p>
  <h2>${code}</h2>
  <p>This code will expire in 10 minutes.</p>`;

const customerToken = (c) => jwt.sign(
  { customer_id: c.customer_id, username: c.username, name: c.name, email: c.email_address, role: 'customer' },
  process.env.JWT_SECRET, { expiresIn: '24h' });

async function uniqueUsername(email) {
  const base = String(email).split('@')[0].replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16) || 'user';
  let candidate = base;
  for (let i = 0; i < 20; i += 1) {
    const { rows } = await pool.query('SELECT 1 FROM customers WHERE lower(username) = lower($1)', [candidate]);
    if (!rows.length) return candidate;
    candidate = `${base}${Math.floor(1000 + Math.random() * 9000)}`;
  }
  return `${base}${Date.now()}`;
}

router.post('/customer/register', async (req, res) => {
  const fullName = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim();
  const password = String(req.body?.password || '');
  if (!fullName) return res.status(400).json({ success: false, field: 'name', message: 'Please enter your name.' });
  if (!email) return res.status(400).json({ success: false, field: 'email', message: 'Please enter your email address.' });
  if (!EMAIL_REGEX.test(email)) return res.status(400).json({ success: false, field: 'email', message: 'Please enter a valid email address (e.g. name@example.com).' });
  if (!password) return res.status(400).json({ success: false, field: 'password', message: 'Please enter a password.' });
  if (!PASSWORD_PATTERN.test(password)) return res.status(400).json({ success: false, field: 'password', message: PASSWORD_RULE });

  let authUserId = null;
  try {
    const existing = await pool.query('SELECT id, auth_user_id FROM customers WHERE lower(email) = lower($1)', [email]);
    if (existing.rows.length && existing.rows[0].auth_user_id) {
      return res.status(409).json({ success: false, field: 'email', message: EMAIL_TAKEN });
    }
    // Created already confirmed so the customer can sign in right away (as before);
    // email_verified_at is set once they enter the code we email them.
    authUserId = await createLogin(email, password, { confirmed: true });
    const username = await uniqueUsername(email);
    let customerId;
    if (existing.rows.length) {
      // A staff member already added this customer (e.g. for a phone order): attach the login.
      customerId = existing.rows[0].id;
      await pool.query('UPDATE customers SET auth_user_id = $1, username = COALESCE(username, $2), full_name = $3 WHERE id = $4',
        [authUserId, username, fullName, customerId]);
    } else {
      const made = await pool.query(
        'INSERT INTO customers (auth_user_id, full_name, email, username) VALUES ($1, $2, $3, $4) RETURNING id',
        [authUserId, fullName, email, username]);
      customerId = made.rows[0].id;
    }

    const code = await issueCode(email, 'email_verify', 10);
    sendEmail({ to: email, subject: 'Verify your email address', html: codeHtml("Welcome to Wrap N' Track!", code), text: `Your verification code is: ${code}` })
      .catch((e) => console.error('verification email failed:', e.message));

    const c = await getProfile(customerId);
    return res.status(201).json({
      success: true,
      message: 'Registration successful.',
      token: customerToken(c),
      customer: {
        customer_id: c.customer_id, username: c.username, name: c.name, email: c.email_address,
        phone_number: c.phone_number, address: c.address, is_verified: false, role: 'customer',
      },
    });
  } catch (error) {
    if (authUserId) deleteLogin(authUserId).catch(() => {});
    if (error.code === 'EMAIL_TAKEN' || error.code === '23505') return res.status(409).json({ success: false, field: 'email', message: EMAIL_TAKEN });
    if (error.code === 'WEAK_PASSWORD') return res.status(400).json({ success: false, field: 'password', message: PASSWORD_RULE });
    console.error('Customer registration error:', error.message);
    return res.status(500).json({ success: false, message: 'We couldn\'t create your account because of a problem on our side. Please try again in a moment.' });
  }
});

router.post('/customer/verify', async (req, res) => {
  const { email, code } = req.body || {};
  try {
    const result = await checkCode(email, 'email_verify', code);
    if (result === 'missing') return res.status(400).json({ success: false, message: 'No verification code found for this email' });
    if (result === 'expired') return res.status(400).json({ success: false, message: 'Verification code has expired' });
    if (result === 'wrong') return res.status(400).json({ success: false, message: 'Invalid verification code' });
    await pool.query('UPDATE customers SET email_verified_at = now() WHERE lower(email) = lower($1) AND email_verified_at IS NULL', [email]);
    return res.json({ success: true, message: 'Email verified successfully' });
  } catch (error) {
    console.error('Customer verify error:', error.message);
    return res.status(500).json({ success: false, message: 'Verification failed. Please try again.' });
  }
});

router.post('/customer/resend-code', async (req, res) => {
  const { email } = req.body || {};
  try {
    const { rows } = await pool.query(
      'SELECT 1 FROM customers WHERE lower(email) = lower($1) AND auth_user_id IS NOT NULL AND email_verified_at IS NULL', [email]);
    if (!rows.length) return res.status(400).json({ success: false, message: 'No unverified account found with this email' });
    const code = await issueCode(email, 'email_verify', 10);
    await sendEmail({ to: email, subject: 'New verification code', html: codeHtml("Wrap N' Track - New Verification Code", code), text: `Your verification code is: ${code}` });
    return res.json({ success: true, message: 'New verification code sent successfully' });
  } catch (error) {
    console.error('Customer resend error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to resend verification code' });
  }
});

router.post('/customer/login', async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!username && !password) return res.status(400).json({ success: false, field: 'username', message: 'Please enter your email or username and your password.' });
  if (!username) return res.status(400).json({ success: false, field: 'username', message: 'Please enter your email or username.' });
  if (!password) return res.status(400).json({ success: false, field: 'password', message: 'Please enter your password.' });

  try {
    const found = await pool.query(
      `SELECT id, email, auth_user_id FROM customers
       WHERE auth_user_id IS NOT NULL AND archived_at IS NULL AND (lower(username) = lower($1) OR lower(email) = lower($1))
       LIMIT 1`, [username]);
    if (found.rows.length) {
      const check = await checkPassword(found.rows[0].email, password);
      if (!check?.id || check.id !== found.rows[0].auth_user_id) {
        return res.status(401).json({ success: false, field: 'password', message: INCORRECT_PASSWORD });
      }
      const c = await getProfile(found.rows[0].id);
      return res.json({
        success: true,
        token: customerToken(c),
        customer: {
          customer_id: c.customer_id, username: c.username, name: c.name, email: c.email_address,
          phone_number: c.phone_number, address: c.address, house_street_number: c.house_street_number,
          region: c.region, region_code: c.region_code, city: c.city, city_code: c.city_code,
          barangay: c.barangay, barangay_code: c.barangay_code, postal_code: c.postal_code,
          avatar_url: c.avatar_url, is_verified: c.is_verified, role: 'customer',
        },
      });
    }

    // Staff can also sign in from this form (as before).
    const staff = await pool.query(
      `SELECT s.id::int AS user_id, s.username AS name, s.email, s.auth_user_id, r.code AS role
       FROM staff s JOIN roles r ON r.id = s.role_id
       WHERE s.archived_at IS NULL AND s.is_active AND (lower(s.username) = lower($1) OR lower(s.email) = lower($1)) LIMIT 1`,
      [username]);
    if (!staff.rows.length) return res.status(401).json({ success: false, field: 'username', message: NO_ACCOUNT });
    const user = staff.rows[0];
    const check = await checkPassword(user.email, password);
    if (!check?.id || check.id !== user.auth_user_id) {
      return res.status(401).json({ success: false, field: 'password', message: INCORRECT_PASSWORD });
    }
    pool.query('UPDATE staff SET last_login_at = now() WHERE id = $1', [user.user_id]).catch(() => {});
    const token = jwt.sign({ user_id: user.user_id, name: user.name, role: user.role, email: user.email }, process.env.JWT_SECRET, { expiresIn: '24h' });
    return res.json({ success: true, token, employee: { user_id: user.user_id, name: user.name, email: user.email, role: user.role } });
  } catch (error) {
    console.error('Customer login error:', error.message);
    return res.status(500).json({ success: false, message: 'We couldn\'t sign you in because of a problem on our side. Please try again in a moment.' });
  }
});

router.get('/check-email', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT 1 FROM customers WHERE lower(email) = lower($1) AND auth_user_id IS NOT NULL', [req.query.email || '']);
    res.json({ exists: rows.length > 0 });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to check email' });
  }
});

router.get('/check-username', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT 1 FROM customers WHERE lower(username) = lower($1)', [req.query.username || '']);
    res.json({ exists: rows.length > 0 });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to check username' });
  }
});

router.get('/customer/get-email/:username', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT email FROM customers WHERE lower(username) = lower($1)', [req.params.username]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, email: rows[0].email });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to get user email' });
  }
});

// Change password by username + current password (customers, then staff). Used by the mobile app.
router.post('/change-password-with-current', async (req, res) => {
  const { username, currentPassword, newPassword } = req.body || {};
  if (!username || !currentPassword || !newPassword) {
    return res.status(400).json({ success: false, message: 'Username, existing password, and new password are required' });
  }
  if (newPassword.length < 8) return res.status(400).json({ success: false, message: 'New password must be at least 8 characters long' });
  try {
    let account = (await pool.query(
      'SELECT email, auth_user_id FROM customers WHERE lower(username) = lower($1) AND auth_user_id IS NOT NULL', [username])).rows[0];
    if (!account) {
      account = (await pool.query('SELECT email, auth_user_id FROM staff WHERE lower(username) = lower($1)', [username])).rows[0];
    }
    if (!account?.auth_user_id) return res.status(404).json({ success: false, message: 'Account not found' });
    const check = await checkPassword(account.email, currentPassword);
    if (!check?.id) return res.status(400).json({ success: false, message: 'Existing password is incorrect' });
    await setPassword(account.auth_user_id, newPassword);
    return res.json({ success: true, message: 'Password changed successfully' });
  } catch (error) {
    console.error('Change password error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to change password' });
  }
});

module.exports = router;
