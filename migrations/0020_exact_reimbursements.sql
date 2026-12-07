ALTER TABLE expense_shares ADD COLUMN partial_paid_minor INTEGER NOT NULL DEFAULT 0
CHECK (partial_paid_minor >= 0 AND partial_paid_minor <= share_amount_minor);

ALTER TABLE expense_shares ADD COLUMN reimbursed_minor INTEGER GENERATED ALWAYS AS
(CASE WHEN status = 'paid' THEN share_amount_minor ELSE partial_paid_minor END) VIRTUAL;

ALTER TABLE expense_shares ADD COLUMN remaining_minor INTEGER GENERATED ALWAYS AS
(CASE WHEN status = 'pending' THEN share_amount_minor - partial_paid_minor ELSE 0 END) VIRTUAL;

ALTER TABLE expense_shares ADD COLUMN bulk_paid_minor INTEGER;

CREATE TABLE reimbursements (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES app_users(id),
  debtor_id TEXT NOT NULL REFERENCES participants(id),
  creditor_id TEXT NOT NULL REFERENCES participants(id),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  applied_minor INTEGER CONSTRAINT reimbursement_exact CHECK (applied_minor IS NULL OR applied_minor = amount_minor),
  remaining_minor INTEGER,
  created_at TEXT NOT NULL,
  proof_key TEXT,
  proof_filename TEXT,
  proof_type TEXT,
  proof_size INTEGER,
  UNIQUE(user_id, idempotency_key),
  CHECK(debtor_id <> creditor_id)
);

CREATE TABLE reimbursement_allocations (
  reimbursement_id TEXT NOT NULL REFERENCES reimbursements(id),
  expense_id TEXT NOT NULL REFERENCES expenses(id),
  share_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
  remaining_minor INTEGER NOT NULL CHECK(remaining_minor >= 0),
  reversed_at TEXT,
  reversed_by_user_id TEXT REFERENCES app_users(id),
  PRIMARY KEY(reimbursement_id, expense_id)
);

CREATE INDEX idx_reimbursement_allocations_expense ON reimbursement_allocations(expense_id);
