-- Source revisions are immutable. A correction creates a new review, even after dismissal.
CREATE TABLE bill_observations (
  id TEXT PRIMARY KEY NOT NULL,
  household_id TEXT NOT NULL REFERENCES households(id),
  submitted_by TEXT NOT NULL REFERENCES app_users(id),
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
  source_hash TEXT NOT NULL,
  source_version INTEGER NOT NULL CHECK (source_version > 0),
  provider TEXT NOT NULL,
  reference TEXT,
  suggested_period TEXT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  due_date TEXT,
  received_at TEXT NOT NULL,
  reviewed_by TEXT REFERENCES app_users(id),
  reviewed_at TEXT,
  period TEXT,
  rule_key TEXT,
  bill_revision TEXT,
  UNIQUE (household_id, submitted_by, client_id, source_hash, source_version),
  FOREIGN KEY (household_id, period, rule_key) REFERENCES household_bills(household_id, period, rule_key),
  CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)),
  CHECK ((period IS NULL) = (rule_key IS NULL) AND (period IS NULL) = (bill_revision IS NULL)),
  CHECK (period IS NULL OR reviewed_at IS NOT NULL)
);

CREATE INDEX bill_observations_queue ON bill_observations(household_id, received_at, id)
  WHERE reviewed_at IS NULL;

CREATE INDEX bill_observations_associated ON bill_observations(household_id, period, rule_key, reviewed_at)
  WHERE period IS NOT NULL;

CREATE VIEW pending_bill_observations AS
SELECT o.* FROM bill_observations o
WHERE o.reviewed_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM bill_observations newer
  WHERE newer.household_id = o.household_id AND newer.submitted_by = o.submitted_by
    AND newer.client_id = o.client_id AND newer.source_hash = o.source_hash
    AND newer.source_version > o.source_version
);
