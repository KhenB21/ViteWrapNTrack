// Order confirmation codes (mounted at /api/otp and the old /api/customers alias).
const express = require('express');
const pool = require('../config/db');
const { issueCode, checkCode } = require('../services/codes');
const { sendEmail } = require('../services/mailer');

const router = express.Router();
const RESEND_COOLDOWN_SECONDS = 30;

// Old codes are removed every 10 minutes.
setInterval(() => {
  pool.query(`DELETE FROM otp_codes WHERE expires_at < now() - interval '1 day'`).catch(() => {});
}, 10 * 60 * 1000).unref();

router.post('/send-otp', async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ success: false, message: 'Email is required' });
  try {
    const { rows } = await pool.query(
      `SELECT EXTRACT(EPOCH FROM (created_at + make_interval(secs => $3) - now()))::int AS wait
       FROM otp_codes WHERE lower(email) = lower($1) AND purpose = $2 ORDER BY created_at DESC LIMIT 1`,
      [email, 'order', RESEND_COOLDOWN_SECONDS]);
    if (rows.length && rows[0].wait > 0) {
      return res.status(429).json({ success: false, message: `Please wait ${rows[0].wait}s before resending` });
    }
    const code = await issueCode(email, 'order', 5);
    try {
      await sendEmail({
        to: email,
        subject: "Your Wrap N' Track OTP",
        text: `Your verification code is: ${code}. It expires in 5 minutes.`,
        html: `<p>Your verification code is: <strong>${code}</strong></p><p>It expires in 5 minutes.</p>`,
      });
      return res.json({ success: true, message: 'OTP sent' });
    } catch (err) {
      console.error('OTP email failed:', err.message);
      return res.status(502).json({ success: false, message: 'Failed to send OTP email' });
    }
  } catch (err) {
    console.error('OTP error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to generate OTP' });
  }
});

router.post('/verify-otp', async (req, res) => {
  const { email, code } = req.body || {};
  if (!email || !code) return res.status(400).json({ success: false, message: 'Email and code are required' });
  try {
    const result = await checkCode(email, 'order', code);
    if (result === 'ok') return res.json({ success: true, message: 'OTP verified' });
    if (result === 'missing') return res.status(400).json({ success: false, message: 'No OTP requested for this email' });
    if (result === 'expired') return res.status(400).json({ success: false, message: 'OTP expired' });
    const { rows } = await pool.query(
      `SELECT attempts FROM otp_codes WHERE lower(email) = lower($1) AND purpose = 'order' AND used_at IS NULL ORDER BY created_at DESC LIMIT 1`, [email]);
    const remaining = Math.max(0, 5 - (rows[0]?.attempts || 5));
    if (remaining === 0) return res.status(429).json({ success: false, message: 'Too many attempts, please request a new code' });
    return res.status(400).json({ success: false, message: `Invalid code. ${remaining} attempts left.` });
  } catch (err) {
    console.error('OTP verify error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to verify OTP' });
  }
});

module.exports = router;
