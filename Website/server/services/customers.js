// Customer profile in the old field names, and saving the default address.
const pool = require('../config/db');

const PROFILE_SQL = `
  SELECT c.id::int AS customer_id, c.username, c.full_name AS name, c.email AS email_address, c.email,
         c.phone AS phone_number, c.telephone,
         CONCAT_WS(', ', a.street, CASE WHEN a.barangay IS NOT NULL THEN 'Barangay ' || a.barangay END, a.city, a.region, a.postal_code) AS address,
         a.street AS house_street_number, a.region, a.region_code, a.city, a.city_code,
         a.barangay, a.barangay_code, a.province, a.postal_code,
         (c.email_verified_at IS NOT NULL) AS is_verified,
         c.avatar_url, NULL AS profile_picture_base64, NULL AS profile_picture_data,
         c.status, c.created_at
  FROM customers c
  LEFT JOIN customer_addresses a ON a.customer_id = c.id AND a.is_default`;

async function getProfile(customerId, client = pool) {
  const { rows } = await client.query(`${PROFILE_SQL} WHERE c.id = $1`, [customerId]);
  return rows[0] || null;
}

/**
 * Updates (or adds) the default address. Only fields that are given are changed.
 * fields: { street, barangay, city, province, region, postal_code, region_code, city_code, barangay_code, drop_off_notes }
 */
async function saveDefaultAddress(customerId, fields, client = pool) {
  const clean = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === 'string' ? v.trim() || null : v ?? null]));
  const existing = await client.query('SELECT id FROM customer_addresses WHERE customer_id = $1 AND is_default', [customerId]);
  if (existing.rows.length) {
    await client.query(
      `UPDATE customer_addresses SET
         street = COALESCE($2, street), barangay = COALESCE($3, barangay), city = COALESCE($4, city),
         province = COALESCE($5, province), region = COALESCE($6, region), postal_code = COALESCE($7, postal_code),
         region_code = COALESCE($8, region_code), city_code = COALESCE($9, city_code),
         barangay_code = COALESCE($10, barangay_code), drop_off_notes = COALESCE($11, drop_off_notes)
       WHERE id = $1`,
      [existing.rows[0].id, clean.street, clean.barangay, clean.city, clean.province, clean.region, clean.postal_code,
        clean.region_code, clean.city_code, clean.barangay_code, clean.drop_off_notes]);
    return existing.rows[0].id;
  }
  if (!clean.street && !clean.city) return null; // nothing to save yet
  const made = await client.query(
    `INSERT INTO customer_addresses (customer_id, street, barangay, city, province, region, postal_code,
                                     region_code, city_code, barangay_code, drop_off_notes, is_default)
     VALUES ($1, COALESCE($2, '-'), $3, COALESCE($4, '-'), $5, $6, $7, $8, $9, $10, $11, true) RETURNING id`,
    [customerId, clean.street, clean.barangay, clean.city, clean.province, clean.region, clean.postal_code,
      clean.region_code, clean.city_code, clean.barangay_code, clean.drop_off_notes]);
  return made.rows[0].id;
}

// Splits an old one-line address ("12 Elm St, Barangay X, City, Region, 1234") into parts.
function splitAddress(line) {
  const parts = String(line || '').split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return {};
  const postal = /^\d{4}$/.test(parts[parts.length - 1]) ? parts.pop() : null;
  const street = parts.shift() || null;
  const barangayIdx = parts.findIndex((p) => /^(barangay|brgy\.?)\s/i.test(p));
  const barangay = barangayIdx >= 0 ? parts.splice(barangayIdx, 1)[0].replace(/^(barangay|brgy\.?)\s+/i, '') : null;
  const city = parts.shift() || null;
  const province = parts.shift() || null;
  return { street, barangay, city, province, postal_code: postal };
}

module.exports = { PROFILE_SQL, getProfile, saveDefaultAddress, splitAddress };
