ALTER TABLE expenses ADD COLUMN itemization TEXT
CHECK (itemization IS NULL OR json_valid(itemization));
