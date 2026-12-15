// Supabase Auth checks passwords and stores them. The server still issues its own
// session token after a successful check, so every route that verifies JWT_SECRET
// keeps working unchanged.
//   - login:            anon key   (SUPABASE_ANON_KEY)
//   - create/change:    secret key (SUPABASE_SERVICE_ROLE_KEY), server only, never sent to the browser
const { createClient } = require('@supabase/supabase-js');

const opts = { auth: { persistSession: false, autoRefreshToken: false } };
let anonClient = null;
let adminClient = null;

function need(name) {
  if (!process.env[name]) throw new Error(`${name} must be set in the server settings`);
  return process.env[name];
}
const anon = () => (anonClient ||= createClient(need('SUPABASE_URL'), need('SUPABASE_ANON_KEY'), opts));
const admin = () => (adminClient ||= createClient(need('SUPABASE_URL'), need('SUPABASE_SERVICE_ROLE_KEY'), opts));

/** Returns { id } when email + password are right, { unconfirmed: true } when the email is not confirmed yet, else null. */
async function checkPassword(email, password) {
  const { data, error } = await anon().auth.signInWithPassword({ email, password });
  if (error) {
    if (/not confirmed/i.test(error.message || '') || error.code === 'email_not_confirmed') return { unconfirmed: true };
    return null;
  }
  return data?.user ? { id: data.user.id } : null;
}

/** Creates a login. Returns the new Supabase user id. Throws { code: 'EMAIL_TAKEN' } if the email is used. */
async function createLogin(email, password, { confirmed = true } = {}) {
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: confirmed });
  if (error) {
    const err = new Error(error.message);
    if (/already.*registered|already exists/i.test(error.message)) err.code = 'EMAIL_TAKEN';
    if (/password/i.test(error.message)) err.code = 'WEAK_PASSWORD';
    throw err;
  }
  return data.user.id;
}

async function updateLogin(authUserId, changes) {
  const { error } = await admin().auth.admin.updateUserById(authUserId, changes);
  if (error) throw new Error(error.message);
}

const setPassword = (authUserId, password) => updateLogin(authUserId, { password });
const setEmail = (authUserId, email) => updateLogin(authUserId, { email, email_confirm: true });
const confirmEmail = (authUserId) => updateLogin(authUserId, { email_confirm: true });

async function deleteLogin(authUserId) {
  if (!authUserId) return;
  const { error } = await admin().auth.admin.deleteUser(authUserId);
  if (error && !/not found/i.test(error.message)) throw new Error(error.message);
}

module.exports = { checkPassword, createLogin, setPassword, setEmail, confirmEmail, deleteLogin };
