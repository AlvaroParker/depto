-- A NULL allocation identifies expectations configured before the inbox or by MCP.
ALTER TABLE expense_expectations ADD COLUMN provider_id TEXT REFERENCES household_information_items(id);

ALTER TABLE expense_expectations ADD COLUMN responsible_id TEXT REFERENCES participants(id);

ALTER TABLE expense_expectations ADD COLUMN allocation_json TEXT CHECK (allocation_json IS NULL OR json_valid(allocation_json));

-- Only explicit actions create a snapshot. Browsing a future period has no side effects.
CREATE TABLE household_bills (
  household_id TEXT NOT NULL REFERENCES households(id),
  rule_key TEXT NOT NULL,
  period TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  revision TEXT NOT NULL,
  actual_minor INTEGER CHECK (actual_minor >= 0),
  due_date TEXT,
  paid_on TEXT,
  expense_id TEXT REFERENCES expenses(id),
  expense_version INTEGER,
  -- The last history entry of the expense when it was linked. Payments also raise its version, so
  -- only a later entry that corrects the expense asks for another review.
  expense_event_id INTEGER,
  -- Where the expense is being prepared. Publishing the draft, or everyone agreeing to the departure
  -- charge, sets expense_id in the same transaction that creates the expense.
  draft_id TEXT UNIQUE REFERENCES expense_drafts(id),
  charge_id TEXT UNIQUE REFERENCES departure_charges(id),
  invoice_key TEXT UNIQUE,
  invoice_name TEXT,
  invoice_type TEXT,
  invoice_size INTEGER,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES app_users(id),
  PRIMARY KEY (household_id, period, rule_key),
  FOREIGN KEY (household_id, rule_key) REFERENCES expense_expectations(household_id, rule_key),
  UNIQUE (household_id, expense_id),
  CHECK ((expense_id IS NULL) = (expense_version IS NULL)),
  CHECK ((expense_id IS NULL) = (expense_event_id IS NULL)),
  CHECK (draft_id IS NULL OR charge_id IS NULL),
  CHECK (invoice_key IS NULL OR (actual_minor IS NOT NULL AND invoice_name IS NOT NULL
    AND invoice_type IS NOT NULL AND invoice_size BETWEEN 1 AND 10485760))
);
