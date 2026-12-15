-- What the online boutique shows, per section. A product can be listed in more than
-- one section (staff pick them in the boutique's "Manage catalogue" panel).
-- This replaces products.shown_in_shop, so "is it in the shop" is stored once.
CREATE TABLE shop_listings (
  category_id  bigint NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  product_id   bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  staff_id     bigint REFERENCES staff(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (category_id, product_id)
);
CREATE INDEX shop_listings_product_idx ON shop_listings (product_id);

INSERT INTO shop_listings (category_id, product_id)
SELECT category_id, id FROM products WHERE shown_in_shop;

ALTER TABLE products DROP COLUMN shown_in_shop;

ALTER TABLE shop_listings ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON shop_listings FROM anon, authenticated;
  END IF;
END $$;
