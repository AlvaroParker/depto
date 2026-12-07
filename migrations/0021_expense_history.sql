CREATE TABLE expense_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  expense_id TEXT NOT NULL REFERENCES expenses(id),
  actor_user_id TEXT,
  occurred_at TEXT NOT NULL,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT
);

CREATE INDEX idx_expense_history_cursor ON expense_history(expense_id, id DESC);

CREATE TABLE expense_history_actor (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  user_id TEXT,
  occurred_at TEXT NOT NULL
);

-- Only the creator and creation time can be reconstructed for historical expenses.
INSERT INTO expense_history(expense_id, actor_user_id, occurred_at, action)
SELECT id, created_by_user_id, created_at, 'created_before_tracking' FROM expenses;

CREATE TRIGGER history_expense_created AFTER INSERT ON expenses
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES (NEW.id, NEW.created_by_user_id, NEW.created_at, 'created',
    NULL,
    json_object('name', NEW.name, 'description', NEW.description, 'amountMinor', NEW.amount_minor, 'paidByParticipantId', NEW.paid_by_participant_id, 'expenseDate', NEW.expense_date, 'kindId', NEW.kind_id, 'splitMode', NEW.split_mode, 'deletedAt', NEW.deleted_at, 'merchantName', NEW.merchant_name, 'merchantRut', NEW.merchant_rut, 'receiptType', NEW.receipt_type, 'folio', NEW.receipt_folio));
END;

CREATE TRIGGER history_expense_updated AFTER UPDATE OF name, description, amount_minor, paid_by_participant_id, expense_date, kind_id, split_mode, deleted_at, merchant_name, merchant_rut, receipt_type, receipt_folio ON expenses
WHEN OLD.name IS NOT NEW.name OR OLD.description IS NOT NEW.description OR OLD.amount_minor IS NOT NEW.amount_minor OR OLD.paid_by_participant_id IS NOT NEW.paid_by_participant_id OR OLD.expense_date IS NOT NEW.expense_date OR OLD.kind_id IS NOT NEW.kind_id OR OLD.split_mode IS NOT NEW.split_mode OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.merchant_name IS NOT NEW.merchant_name OR OLD.merchant_rut IS NOT NEW.merchant_rut OR OLD.receipt_type IS NOT NEW.receipt_type OR OLD.receipt_folio IS NOT NEW.receipt_folio
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES (NEW.id, (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), CASE WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN 'deleted' WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN 'restored' ELSE 'expense_updated' END,
    json_object('name', OLD.name, 'description', OLD.description, 'amountMinor', OLD.amount_minor, 'paidByParticipantId', OLD.paid_by_participant_id, 'expenseDate', OLD.expense_date, 'kindId', OLD.kind_id, 'splitMode', OLD.split_mode, 'deletedAt', OLD.deleted_at, 'merchantName', OLD.merchant_name, 'merchantRut', OLD.merchant_rut, 'receiptType', OLD.receipt_type, 'folio', OLD.receipt_folio),
    json_object('name', NEW.name, 'description', NEW.description, 'amountMinor', NEW.amount_minor, 'paidByParticipantId', NEW.paid_by_participant_id, 'expenseDate', NEW.expense_date, 'kindId', NEW.kind_id, 'splitMode', NEW.split_mode, 'deletedAt', NEW.deleted_at, 'merchantName', NEW.merchant_name, 'merchantRut', NEW.merchant_rut, 'receiptType', NEW.receipt_type, 'folio', NEW.receipt_folio));
END;

CREATE TRIGGER history_participant_added AFTER INSERT ON expense_shares
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES (NEW.expense_id, (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'participant_added',
    NULL,
    json_object('shareId', NEW.id, 'participantId', NEW.participant_id, 'shareAmountMinor', NEW.share_amount_minor, 'paidToParticipantId', NEW.paid_to_participant_id, 'status', NEW.status, 'reimbursedMinor', NEW.reimbursed_minor, 'remainingMinor', NEW.remaining_minor));
END;

CREATE TRIGGER history_participant_removed AFTER DELETE ON expense_shares
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES (OLD.expense_id, (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'participant_removed',
    json_object('shareId', OLD.id, 'participantId', OLD.participant_id, 'shareAmountMinor', OLD.share_amount_minor, 'paidToParticipantId', OLD.paid_to_participant_id, 'status', OLD.status, 'reimbursedMinor', OLD.reimbursed_minor, 'remainingMinor', OLD.remaining_minor),
    NULL);
END;

CREATE TRIGGER history_share_updated AFTER UPDATE ON expense_shares
WHEN OLD.id IS NOT NEW.id OR OLD.participant_id IS NOT NEW.participant_id OR OLD.share_amount_minor IS NOT NEW.share_amount_minor OR OLD.paid_to_participant_id IS NOT NEW.paid_to_participant_id OR OLD.status IS NOT NEW.status OR OLD.reimbursed_minor IS NOT NEW.reimbursed_minor OR OLD.remaining_minor IS NOT NEW.remaining_minor
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES (NEW.expense_id, (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'share_updated',
    json_object('shareId', OLD.id, 'participantId', OLD.participant_id, 'shareAmountMinor', OLD.share_amount_minor, 'paidToParticipantId', OLD.paid_to_participant_id, 'status', OLD.status, 'reimbursedMinor', OLD.reimbursed_minor, 'remainingMinor', OLD.remaining_minor),
    json_object('shareId', NEW.id, 'participantId', NEW.participant_id, 'shareAmountMinor', NEW.share_amount_minor, 'paidToParticipantId', NEW.paid_to_participant_id, 'status', NEW.status, 'reimbursedMinor', NEW.reimbursed_minor, 'remainingMinor', NEW.remaining_minor));
END;

CREATE TRIGGER history_proof_added AFTER INSERT ON expense_share_payment_proofs
WHEN EXISTS(SELECT 1 FROM expense_shares WHERE id=NEW.share_id)
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES ((SELECT expense_id FROM expense_shares WHERE id=NEW.share_id), (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'proof_added',
    NULL,
    json_object('shareId', NEW.share_id, 'filename', NEW.filename));
END;

CREATE TRIGGER history_proof_replaced AFTER UPDATE ON expense_share_payment_proofs
WHEN EXISTS(SELECT 1 FROM expense_shares WHERE id=NEW.share_id)
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES ((SELECT expense_id FROM expense_shares WHERE id=NEW.share_id), (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'proof_replaced',
    json_object('shareId', OLD.share_id, 'filename', OLD.filename),
    json_object('shareId', NEW.share_id, 'filename', NEW.filename));
END;

CREATE TRIGGER history_proof_removed AFTER DELETE ON expense_share_payment_proofs
WHEN EXISTS(SELECT 1 FROM expense_shares WHERE id=OLD.share_id)
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES ((SELECT expense_id FROM expense_shares WHERE id=OLD.share_id), (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'proof_removed',
    json_object('shareId', OLD.share_id, 'filename', OLD.filename),
    NULL);
END;

-- Deleting a share cascades to its proof after the share row is gone, so the trigger above
-- cannot find the expense. Record the proof removal while the share still exists.
CREATE TRIGGER history_proof_removed_with_share BEFORE DELETE ON expense_shares
WHEN EXISTS(SELECT 1 FROM expense_share_payment_proofs WHERE share_id=OLD.id)
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES (OLD.expense_id, (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'proof_removed',
    json_object('shareId', OLD.id, 'filename', (SELECT filename FROM expense_share_payment_proofs WHERE share_id=OLD.id)),
    NULL);
END;

CREATE TRIGGER history_reimbursement AFTER INSERT ON reimbursement_allocations
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES (NEW.expense_id, (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'reimbursement_recorded',
    NULL,
    json_object('reimbursementId', NEW.reimbursement_id, 'shareId', NEW.share_id, 'amountMinor', NEW.amount_minor, 'remainingMinor', NEW.remaining_minor, 'reversedAt', NEW.reversed_at));
END;

CREATE TRIGGER history_reversal AFTER UPDATE OF reversed_at ON reimbursement_allocations
WHEN OLD.reversed_at IS NOT NEW.reversed_at
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES (NEW.expense_id, (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'reimbursement_reversed',
    json_object('reimbursementId', OLD.reimbursement_id, 'shareId', OLD.share_id, 'amountMinor', OLD.amount_minor, 'remainingMinor', OLD.remaining_minor, 'reversedAt', OLD.reversed_at),
    json_object('reimbursementId', NEW.reimbursement_id, 'shareId', NEW.share_id, 'amountMinor', NEW.amount_minor, 'remainingMinor', NEW.remaining_minor, 'reversedAt', NEW.reversed_at));
END;

CREATE TRIGGER history_item_edits AFTER UPDATE OF itemization ON expenses
WHEN OLD.itemization IS NOT NEW.itemization
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  SELECT NEW.id, (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'item_updated', o.value, n.value
  FROM json_each(OLD.itemization, '$.items') o
  FULL OUTER JOIN json_each(NEW.itemization, '$.items') n
    ON json_extract(o.value,'$.id') = json_extract(n.value,'$.id')
  -- Compare fields, not raw JSON text, so key order alone never counts as an edit.
  WHERE o.value IS NULL OR n.value IS NULL
    OR json_extract(o.value,'$.label') IS NOT json_extract(n.value,'$.label')
    OR json_extract(o.value,'$.netAmountMinor') IS NOT json_extract(n.value,'$.netAmountMinor')
    OR json_extract(o.value,'$.participantIds') IS NOT json_extract(n.value,'$.participantIds')
    OR json_extract(o.value,'$.discountMinor') IS NOT json_extract(n.value,'$.discountMinor')
    OR json_extract(o.value,'$.finalAmountMinor') IS NOT json_extract(n.value,'$.finalAmountMinor')
    OR json_extract(o.value,'$.shareAllocations') IS NOT json_extract(n.value,'$.shareAllocations');
END;
