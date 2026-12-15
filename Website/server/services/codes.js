// Six-digit one-time codes (order confirmation, password reset, email confirmation).
// Only a hash of the code is stored, it expires, and it allows 5 tries.
const crypto = require('crypto');
const pool = require('../config/db');

const hash = (email, code) => crypto.createHash('sha256').update(`${String(email).toLowerCase()}:${code}`).digest('hex');

/** Makes a new code (older unused ones for the same email + purpose stop working). */
async function issueCode(email, purpose, minutes = 15) {
  const code = crypto.randomInt(100000, 1000000).toString();
  await pool.query(`UPDATE otp_codes SET used_at = now() WHERE lower(email) = lower($1) AND purpose = $2 AND used_at IS NULL`, [email, purpose]);
  await pool.query(
    `INSERT INTO otp_codes (email, purpose, code_hash, expires_at) VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
    [email, purpose, hash(email, code), minutes]);
  return code;
}

/**
 * Checks a code. Returns 'ok', 'expired', 'wrong' or 'missing'.
 * consume=true marks it used so it cannot be used again.
 */
async function checkCode(email, purpose, code, { consume = true } = {}) {
  const { rows } = await pool.query(
    `SELECT id, code_hash, expires_at, attempts FROM otp_codes
     WHERE lower(email) = lower($1) AND purpose = $2 AND used_at IS NULL
     ORDER BY created_at DESC LIMIT 1`, [email, purpose]);
  if (!rows.length) return 'missing';
  const row = rows[0];
  if (new Date(row.expires_at) < new Date() || row.attempts >= 5) return 'expired';
  if (row.code_hash !== hash(email, String(code || '').trim())) {
    await pool.query('UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1', [row.id]);
    return 'wrong';
  }
  if (consume) await pool.query('UPDATE otp_codes SET used_at = now() WHERE id = $1', [row.id]);
  return 'ok';
}

module.exports = { issueCode, checkCode };
