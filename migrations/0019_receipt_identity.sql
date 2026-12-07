ALTER TABLE expenses ADD COLUMN merchant_name TEXT;

ALTER TABLE expenses ADD COLUMN merchant_rut TEXT;

ALTER TABLE expenses ADD COLUMN receipt_type TEXT;

ALTER TABLE expenses ADD COLUMN receipt_folio TEXT;

CREATE INDEX idx_expense_fiscal_receipt
ON expenses (merchant_rut, receipt_type, receipt_folio) WHERE deleted_at IS NULL;

CREATE INDEX idx_expense_receipt_date_amount
ON expenses (expense_date, amount_minor) WHERE deleted_at IS NULL;
