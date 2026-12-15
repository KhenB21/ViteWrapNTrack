-- The address picker sends Philippine region / city / barangay codes; keep them with the address.
ALTER TABLE customer_addresses
  ADD COLUMN IF NOT EXISTS region        text,
  ADD COLUMN IF NOT EXISTS region_code   text,
  ADD COLUMN IF NOT EXISTS city_code     text,
  ADD COLUMN IF NOT EXISTS barangay_code text;

-- When the customer proved they own their email (sign-up code or order code).
-- Their Supabase login is created already confirmed, so they can sign in and shop first, as before.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
