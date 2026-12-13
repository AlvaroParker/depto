-- A payment's original allocations have no separate application timestamp.
-- Install the distinction before any Worker can reapply released money.
ALTER TABLE reimbursement_allocations ADD COLUMN applied_at TEXT;
