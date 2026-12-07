CREATE TABLE expense_expectations (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  start_month TEXT NOT NULL,
  end_month TEXT CHECK (end_month IS NULL OR end_month >= start_month),
  interval_months INTEGER NOT NULL CHECK (interval_months BETWEEN 1 AND 60),
  due_day INTEGER CHECK (due_day BETWEEN 1 AND 31),
  expected_amount_minor INTEGER CHECK (expected_amount_minor >= 0),
  kind_id TEXT REFERENCES expense_kinds(id),
  merchant_name TEXT,
  expense_name TEXT,
  payer_id TEXT REFERENCES participants(id),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  updated_by_user_id TEXT NOT NULL REFERENCES app_users(id),
  updated_at TEXT NOT NULL,
  CHECK (kind_id IS NOT NULL OR merchant_name IS NOT NULL OR expense_name IS NOT NULL)
);

CREATE INDEX idx_expected_months ON expense_expectations(enabled,start_month,end_month);
