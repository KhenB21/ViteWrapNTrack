-- Units of measure: use the same list the web app offers (Each, Piece, Box ...).
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_uom_check;
UPDATE products SET uom = CASE uom
  WHEN 'pc' THEN 'Piece' WHEN 'box' THEN 'Box' WHEN 'pack' THEN 'Bag' WHEN 'set' THEN 'Set'
  WHEN 'bottle' THEN 'Unit' WHEN 'jar' THEN 'Unit' WHEN 'kg' THEN 'Kilogram' WHEN 'g' THEN 'Gram'
  WHEN 'l' THEN 'Liter' WHEN 'ml' THEN 'Milliliter' WHEN 'roll' THEN 'Roll' WHEN 'm' THEN 'Meter'
  ELSE uom END;
ALTER TABLE products ALTER COLUMN uom SET DEFAULT 'Piece';
ALTER TABLE products ADD CONSTRAINT products_uom_check CHECK (uom IN (
  'Each', 'Piece', 'Set', 'Pair', 'Dozen', 'Roll', 'Sheet', 'Bag', 'Box', 'Bundle', 'Meter',
  'Centimeter', 'Foot', 'Gram', 'Kilogram', 'Milliliter', 'Liter', 'Kit', 'Unit', 'Task'));
