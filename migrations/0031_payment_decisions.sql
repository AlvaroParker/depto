-- A payment can cover several purchases. Only the part on the deleted purchase
-- can be saved as credit or retired. Archiving a historical entry is distinct
-- from declaring that the original bank transfer never happened.
CREATE TABLE payment_decisions (
  allocation_id INTEGER PRIMARY KEY REFERENCES reimbursement_allocations(id),
  decision TEXT NOT NULL CHECK (decision IN ('credit', 'cancel', 'archive')),
  decided_at TEXT NOT NULL,
  actor_user_id TEXT REFERENCES app_users(id),
  reviewed_version INTEGER,
  CHECK (decision = 'archive' OR (actor_user_id IS NOT NULL AND reviewed_version IS NOT NULL))
);

-- Keep the 0030 columns for older readers and for the allocation limit trigger.
-- A cancelled portion remains accounted for even after its expense is restored.
DROP VIEW reimbursement_totals;

CREATE VIEW reimbursement_totals AS
SELECT
  r.id AS reimbursement_id,
  (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
   JOIN expenses e ON e.id = a.expense_id
   WHERE a.reimbursement_id = r.id AND a.reversed_at IS NULL AND e.deleted_at IS NULL)
    AS applied_minor,
  (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
   JOIN expenses e ON e.id = a.expense_id
   WHERE a.reimbursement_id = r.id AND a.reversed_at IS NULL AND e.deleted_at IS NOT NULL)
    AS held_minor,
  CASE WHEN r.voided_at IS NOT NULL THEN 0 ELSE r.amount_minor -
    (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
     LEFT JOIN payment_decisions d ON d.allocation_id = a.id
     WHERE a.reimbursement_id = r.id AND (a.reversed_at IS NULL OR d.decision IN ('cancel','archive')))
  END AS unapplied_minor
FROM reimbursements r;

-- One insert settles one allocation. Wait for the last allocation on this
-- share before resetting it so ledger_share_reopened cannot release a sibling.
-- Proofs remain in reimbursement_proofs and in the private object store.
CREATE TRIGGER decide_deleted_payment AFTER INSERT ON payment_decisions
BEGIN
  UPDATE reimbursement_allocations
  SET reversed_at = NEW.decided_at, reversed_by_user_id = NEW.actor_user_id,
      release_reason = 'released'
  WHERE id = NEW.allocation_id AND reversed_at IS NULL AND EXISTS (
    SELECT 1 FROM expenses e JOIN expense_shares s ON s.expense_id = e.id
    JOIN reimbursements r ON r.id = reimbursement_allocations.reimbursement_id
    WHERE e.id = reimbursement_allocations.expense_id AND e.deleted_at IS NOT NULL
      AND e.currency = 'CLP' AND e.household_id = r.household_id AND r.voided_at IS NULL
      AND s.id = reimbursement_allocations.share_id AND s.participant_id = r.debtor_id
      AND s.paid_to_participant_id = r.creditor_id
  );
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'invalid deleted payment') END;
  -- Annotate the reversal just written by history_reversal in this same statement.
  UPDATE expense_history SET after_json = json_set(after_json, '$.decision', NEW.decision)
  WHERE id = (SELECT MAX(id) FROM expense_history) AND action = 'reimbursement_reversed'
    AND expense_id = (SELECT expense_id FROM reimbursement_allocations WHERE id = NEW.allocation_id)
    AND json_extract(after_json, '$.reversedAt') = NEW.decided_at;
  DELETE FROM expense_share_payment_proofs
  WHERE share_id = (SELECT share_id FROM reimbursement_allocations WHERE id = NEW.allocation_id)
    AND NOT EXISTS (SELECT 1 FROM reimbursement_allocations a
                    WHERE a.share_id = expense_share_payment_proofs.share_id AND a.reversed_at IS NULL);
  UPDATE expense_shares
  SET partial_paid_minor = 0, status = 'pending', paid_at = NULL, marked_by_user_id = NULL,
      bulk_payment_id = NULL, bulk_paid_minor = NULL, updated_at = NEW.decided_at
  WHERE id = (SELECT share_id FROM reimbursement_allocations WHERE id = NEW.allocation_id)
    AND NOT EXISTS (SELECT 1 FROM reimbursement_allocations a
                    WHERE a.share_id = expense_shares.id AND a.reversed_at IS NULL);
END;
