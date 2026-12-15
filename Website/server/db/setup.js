#!/usr/bin/env node
// Sets up the NEW ViteWrapNTrack database:
//   1. runs every file in db/schema/ that has not run yet (recorded in schema_migrations)
//   2. with --sample, loads made-up test data from db/seed/sample_data.sql (once)
//   3. creates the Admin staff account in Supabase Auth and links it to the staff table
//
// Usage (from the repo root):  pnpm db:setup            or   pnpm db:setup -- --sample
// Needs in Website/server/.env.local: DB_*, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// ADMIN_USERNAME, ADMIN_EMAIL, ADMIN_PASSWORD. Never point it at the stable database.
const fs = require('fs');
const path = require('path');
require('../config/env')();
const pool = require('../config/db');
const { createClient } = require('@supabase/supabase-js');

const schemaDir = path.join(__dirname, 'schema');
const sampleFile = path.join(__dirname, 'seed', 'sample_data.sql');
const withSample = process.argv.includes('--sample');

async function runFile(client, name, sql) {
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    await client.query('COMMIT');
    console.log(`  ✓ ${name}`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw new Error(`${name} failed: ${err.message}`);
  }
}

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, ran_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));

    // Safety check: refuse to run on a database that already has the old Wrap-N-Track tables.
    if (done.size === 0) {
      const old = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public'
         AND table_name IN ('inventory_items', 'customer_details', 'order_history') LIMIT 1`
      );
      if (old.rows.length) {
        throw new Error('This database has the OLD Wrap-N-Track tables. Point DB_* at the new Supabase project.');
      }
    }

    const files = fs.readdirSync(schemaDir).filter((f) => f.endsWith('.sql')).sort();
    console.log('Schema:');
    for (const file of files) {
      if (done.has(file)) { console.log(`  - ${file} (already done)`); continue; }
      await runFile(client, file, fs.readFileSync(path.join(schemaDir, file), 'utf8'));
    }
    if (withSample) {
      console.log('Sample data:');
      if (done.has('seed/sample_data.sql')) console.log('  - already loaded');
      else await runFile(client, 'seed/sample_data.sql', fs.readFileSync(sampleFile, 'utf8'));
    }
  } finally {
    client.release();
  }
}

async function createAdmin() {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ADMIN_USERNAME, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  const missing = Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ADMIN_USERNAME, ADMIN_EMAIL, ADMIN_PASSWORD })
    .filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.log(`Admin account: skipped (missing ${missing.join(', ')})`);
    return;
  }
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

  // Find or create the Supabase Auth user.
  let authUser = null;
  const created = await supabase.auth.admin.createUser({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD, email_confirm: true });
  if (created.error) {
    for (let page = 1; !authUser && page <= 20; page += 1) {
      const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
      if (error) throw error;
      authUser = data.users.find((u) => (u.email || '').toLowerCase() === ADMIN_EMAIL.toLowerCase()) || null;
      if (data.users.length < 200) break;
    }
    if (!authUser) throw new Error(`Could not create the admin login: ${created.error.message}`);
  } else {
    authUser = created.data.user;
  }

  const { rows } = await pool.query(
    `INSERT INTO staff (auth_user_id, role_id, first_name, last_name, username, email)
     SELECT $1, r.id, 'Admin', 'Account', $2, $3 FROM roles r WHERE r.code = 'admin'
     ON CONFLICT (auth_user_id) DO UPDATE SET username = EXCLUDED.username, email = EXCLUDED.email
     RETURNING id`,
    [authUser.id, ADMIN_USERNAME, ADMIN_EMAIL]
  );
  console.log(`Admin account: ready (staff id ${rows[0].id}, username "${ADMIN_USERNAME}")`);
}

(async () => {
  try {
    await migrate();
    await createAdmin();
    console.log('Done.');
    process.exit(0);
  } catch (err) {
    console.error('Setup failed:', err.message);
    process.exit(1);
  }
})();
