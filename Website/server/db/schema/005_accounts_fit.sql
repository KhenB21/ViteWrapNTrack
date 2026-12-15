-- Customers can pick a username on their profile (the web app shows and edits it).
ALTER TABLE customers ADD COLUMN IF NOT EXISTS username text;
CREATE UNIQUE INDEX IF NOT EXISTS customers_username_key ON customers (lower(username)) WHERE username IS NOT NULL;

-- One-time codes are also used for password reset and for confirming a new customer's email.
ALTER TABLE otp_codes DROP CONSTRAINT IF EXISTS otp_codes_purpose_check;
ALTER TABLE otp_codes ADD CONSTRAINT otp_codes_purpose_check
  CHECK (purpose IN ('order', 'password_reset', 'email_verify'));
