const express = require('express');
const router = express.Router();
// Use centralized pool (migrated from legacy ../db)
const pool = require('../config/db');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage() });
const jwt = require('jsonwebtoken');
const { checkPassword, setPassword, setEmail } = require('../services/supabaseAuth');
const { getProfile, saveDefaultAddress } = require('../services/customers');
const { issueCode, checkCode } = require('../services/codes');
const { sendEmail } = require('../services/mailer');
const { uploadImage, removeImage } = require('../services/images');
const { isValidRegion, isValidCity, isValidBarangay } = require('../data/philippineLocations');

// Authentication middleware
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
    // For customer routes, we expect the token to contain customer_id
    if (!decoded.customer_id) {
      return res.status(401).json({
        success: false,
        message: 'Invalid token for customer access'
      });
    }
    req.user = decoded;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'Invalid token'
    });
  }
};


const profileJson = (c) => ({
  customer_id: c.customer_id, username: c.username, name: c.name, email: c.email_address,
  email_address: c.email_address, phone_number: c.phone_number, address: c.address,
  house_street_number: c.house_street_number, region: c.region, region_code: c.region_code,
  city: c.city, city_code: c.city_code, barangay: c.barangay, barangay_code: c.barangay_code,
  postal_code: c.postal_code, is_verified: c.is_verified, avatar_url: c.avatar_url,
  profile_picture_base64: null, created_at: c.created_at,
});

router.get('/profile', verifyToken, async (req, res) => {
  try {
    const c = await getProfile(req.user.customer_id);
    if (!c) return res.status(404).json({ success: false, message: 'Customer not found' });
    return res.json({ success: true, customer: profileJson(c) });
  } catch (error) {
    console.error('Customer profile error:', error.message);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

router.put('/profile', verifyToken, async (req, res) => {
  const customerId = req.user.customer_id;
  const {
    name, username, email_address, phone_number, house_street_number, region, region_code,
    city, city_code, barangay, barangay_code, postal_code,
  } = req.body;

  if (!name?.trim()) return res.status(400).json({ success: false, message: 'Name is required' });
  if (!username?.trim()) return res.status(400).json({ success: false, message: 'Username is required' });
  if (!email_address?.trim()) return res.status(400).json({ success: false, message: 'Email is required' });
  if (phone_number && !/^(09\d{9}|\+639\d{9})$/.test(phone_number)) {
    return res.status(400).json({ success: false, message: 'Please enter a valid Philippine mobile number (09XXXXXXXXX or +639XXXXXXXXX)' });
  }
  if (region_code && !isValidRegion(region_code, region)) return res.status(400).json({ success: false, message: 'Please select a valid region' });
  if (city_code && !isValidCity(region_code, city_code, city)) return res.status(400).json({ success: false, message: 'Please select a valid city' });
  if (barangay_code && !isValidBarangay(city_code, barangay_code, barangay)) return res.status(400).json({ success: false, message: 'Please select a valid barangay' });
  if (postal_code && !/^\d{4}$/.test(postal_code)) return res.status(400).json({ success: false, message: 'Postal code must be 4 digits' });

  const client = await pool.connect();
  try {
    if ((await client.query('SELECT 1 FROM customers WHERE lower(username) = lower($1) AND id <> $2', [username.trim(), customerId])).rows.length) {
      return res.status(400).json({ success: false, message: 'Username already taken' });
    }
    if ((await client.query('SELECT 1 FROM customers WHERE lower(email) = lower($1) AND id <> $2', [email_address.trim(), customerId])).rows.length) {
      return res.status(400).json({ success: false, message: 'Email already registered' });
    }
    const current = await client.query('SELECT email, auth_user_id FROM customers WHERE id = $1', [customerId]);
    if (!current.rows.length) return res.status(404).json({ success: false, message: 'Customer not found' });
    const emailChanged = String(current.rows[0].email || '').toLowerCase() !== email_address.trim().toLowerCase();

    await client.query('BEGIN');
    await client.query(
      `UPDATE customers SET full_name = $1, username = $2, email = $3, phone = COALESCE($4, phone),
              email_verified_at = CASE WHEN $5 THEN NULL ELSE email_verified_at END
       WHERE id = $6`,
      [name.trim(), username.trim(), email_address.trim(), phone_number || null, emailChanged, customerId]);
    await saveDefaultAddress(customerId, {
      street: house_street_number, barangay, city, region, postal_code, region_code, city_code, barangay_code,
    }, client);
    if (emailChanged && current.rows[0].auth_user_id) await setEmail(current.rows[0].auth_user_id, email_address.trim());
    await client.query('COMMIT');

    if (emailChanged) {
      const code = await issueCode(email_address.trim(), 'email_verify', 24 * 60);
      sendEmail({ to: email_address.trim(), subject: 'Verify your new email address', text: `Your verification code is: ${code}`, html: `<p>Your verification code is: <strong>${code}</strong></p>` })
        .catch((e) => console.error('verification email failed:', e.message));
    }
    const c = await getProfile(customerId);
    return res.json({ success: true, message: 'Profile updated successfully', customer: profileJson(c) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Customer profile update error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to update profile' });
  } finally {
    client.release();
  }
});

router.post('/profile-picture', verifyToken, upload.single('profilePicture'), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
  if (!req.file.mimetype.startsWith('image/')) return res.status(400).json({ success: false, message: 'File must be an image' });
  if (req.file.size > 5 * 1024 * 1024) return res.status(400).json({ success: false, message: 'File size must be less than 5MB' });
  try {
    const uploaded = await uploadImage(req.file.buffer, 'avatars');
    const { rows } = await pool.query(
      `UPDATE customers c SET avatar_url = $1, avatar_public_id = $2 FROM customers prev
       WHERE c.id = $3 AND prev.id = c.id RETURNING prev.avatar_public_id`, [uploaded.url, uploaded.public_id, req.user.customer_id]);
    if (!rows.length) { removeImage(uploaded.public_id); return res.status(404).json({ success: false, message: 'Customer not found' }); }
    removeImage(rows[0].avatar_public_id);
    return res.json({ success: true, message: 'Profile picture updated successfully', avatar_url: uploaded.url, profile_picture_data: null });
  } catch (error) {
    console.error('Customer picture error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to update profile picture' });
  }
});

router.post('/verify-email', async (req, res) => {
  const { email, code } = req.body || {};
  try {
    const result = await checkCode(email, 'email_verify', code);
    if (result !== 'ok') return res.status(400).json({ success: false, message: 'Invalid or expired verification code' });
    await pool.query('UPDATE customers SET email_verified_at = now() WHERE lower(email) = lower($1)', [email]);
    return res.json({ success: true, message: 'Email verified successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to verify email' });
  }
});

router.post('/resend-verification', async (req, res) => {
  const { email } = req.body || {};
  try {
    const { rows } = await pool.query('SELECT 1 FROM customers WHERE lower(email) = lower($1) AND email_verified_at IS NULL', [email]);
    if (!rows.length) return res.status(400).json({ success: false, message: 'No unverified account found with this email' });
    const code = await issueCode(email, 'email_verify', 24 * 60);
    await sendEmail({ to: email, subject: 'Your verification code', text: `Your verification code is: ${code}`, html: `<p>Your verification code is: <strong>${code}</strong></p>` });
    return res.json({ success: true, message: 'New verification code sent successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to resend verification code' });
  }
});

router.post('/profile/address', verifyToken, async (req, res) => {
  const { address } = req.body || {};
  if (!address || !address.trim()) return res.status(400).json({ success: false, message: 'Address is required' });
  try {
    await saveDefaultAddress(req.user.customer_id, { street: address.trim() });
    return res.json({ success: true, street: address.trim() });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to save address' });
  }
});

// Called after the customer confirms an order code sent to their email.
router.put('/mark-verified', verifyToken, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'UPDATE customers SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 RETURNING id', [req.user.customer_id]);
    if (!rows.length) return res.status(404).json({ success: false, message: 'Customer not found' });
    return res.json({ success: true, is_verified: true });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to update verification status' });
  }
});

router.put('/change-password', verifyToken, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) return res.status(400).json({ success: false, message: 'Current password and new password are required' });
  if (newPassword.length < 8) return res.status(400).json({ success: false, message: 'New password must be at least 8 characters long' });
  try {
    const { rows } = await pool.query('SELECT email, auth_user_id FROM customers WHERE id = $1', [req.user.customer_id]);
    if (!rows.length || !rows[0].auth_user_id) return res.status(404).json({ success: false, message: 'Customer not found' });
    const check = await checkPassword(rows[0].email, currentPassword);
    if (!check?.id) return res.status(400).json({ success: false, message: 'Current password is incorrect' });
    await setPassword(rows[0].auth_user_id, newPassword);
    return res.json({ success: true, message: 'Password changed successfully' });
  } catch (error) {
    console.error('Customer change password error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to change password' });
  }
});

module.exports = router;
