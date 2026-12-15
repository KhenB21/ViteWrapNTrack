// Supabase Auth: checks passwords and owns password reset / email verification.
// The server still issues its own short session token after a successful check,
// so every existing route that verifies JWT_SECRET keeps working unchanged.
const { createClient } = require('@supabase/supabase-js');

let anonClient = null;

function getAuthClient() {
  if (anonClient) return anonClient;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;
  if (!url || !key) {
    throw new Error('SUPABASE_URL and SUPABASE_ANON_KEY must be set for login');
  }
  anonClient = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return anonClient;
}

// Returns the Supabase user id when the email + password are correct, otherwise null.
async function checkPassword(email, password) {
  const { data, error } = await getAuthClient().auth.signInWithPassword({ email, password });
  if (error || !data?.user) return null;
  return data.user.id;
}

module.exports = { checkPassword };
