ALTER TABLE expenses ADD COLUMN version INTEGER NOT NULL DEFAULT 1
CONSTRAINT valid_expense_version CHECK (version > 0);

CREATE TRIGGER expense_version_updated AFTER UPDATE ON expenses
WHEN NEW.version = OLD.version
BEGIN
  UPDATE expenses SET version = version + 1 WHERE id = NEW.id;
END;

CREATE TRIGGER expense_shares_version_insert AFTER INSERT ON expense_shares
BEGIN
  UPDATE expenses SET version = version + 1 WHERE id = NEW.expense_id;
END;

CREATE TRIGGER expense_shares_version_update AFTER UPDATE ON expense_shares
BEGIN
  UPDATE expenses SET version = version + 1 WHERE id = NEW.expense_id;
END;

CREATE TRIGGER expense_shares_version_delete AFTER DELETE ON expense_shares
BEGIN
  UPDATE expenses SET version = version + 1 WHERE id = OLD.expense_id;
END;

CREATE TRIGGER expense_share_payment_proofs_version_insert AFTER INSERT ON expense_share_payment_proofs
BEGIN
  UPDATE expenses SET version = version + 1 WHERE id = (SELECT expense_id FROM expense_shares WHERE id = NEW.share_id);
END;

CREATE TRIGGER expense_share_payment_proofs_version_update AFTER UPDATE ON expense_share_payment_proofs
BEGIN
  UPDATE expenses SET version = version + 1 WHERE id = (SELECT expense_id FROM expense_shares WHERE id = NEW.share_id);
END;

CREATE TRIGGER expense_share_payment_proofs_version_delete AFTER DELETE ON expense_share_payment_proofs
BEGIN
  UPDATE expenses SET version = version + 1 WHERE id = (SELECT expense_id FROM expense_shares WHERE id = OLD.share_id);
END;
