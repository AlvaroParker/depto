-- Optional email summaries for each member of a household.
--
-- Everything here is additive and starts empty. No row means nobody asked for mail, so applying this
-- migration never sends anything. There are no triggers on existing tables, because earlier Worker
-- versions compare the number of changed rows after writing a bill.

-- Older invoices have no known arrival time. Paying or linking one is not a new price.
ALTER TABLE household_bills ADD COLUMN amount_changed_at TEXT;

-- What members receive when they follow the household. It never turns mail on for anyone.
-- `settings` holds the hour, the days of notice, the chosen kinds, and since when each one counts.
CREATE TABLE notification_defaults (
  household_id TEXT PRIMARY KEY REFERENCES households(id),
  settings TEXT NOT NULL CHECK (json_valid(settings)),
  revision TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- One person's choice in one household. `joined_at` copies the membership it was made in, so
-- leaving and coming back requires asking for mail again.
CREATE TABLE notification_preferences (
  household_id TEXT NOT NULL REFERENCES households(id),
  user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  joined_at TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  follows_household INTEGER NOT NULL CHECK (follows_household IN (0, 1)),
  settings TEXT NOT NULL CHECK (json_valid(settings)),
  revision TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (household_id, user_id)
);

-- At most one summary per person, household and Santiago day. The unique key and the lease keep
-- overlapping scheduled runs from building or sending the same summary.
-- `body` is the exact provider request. Retries repeat it under the same idempotency key, and it is
-- erased as soon as the summary is sent or abandoned.
CREATE TABLE notification_deliveries (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id),
  user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  local_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'empty', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
  next_attempt_at TEXT NOT NULL,
  lease_token TEXT,
  lease_until TEXT,
  idempotency_key TEXT,
  settings_revision TEXT,
  body TEXT CHECK (body IS NULL OR json_valid(body)),
  built_at TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (household_id, user_id, local_date),
  CHECK ((status = 'pending') = (finished_at IS NULL)),
  CHECK (status = 'pending' OR body IS NULL),
  CHECK ((body IS NULL) = (built_at IS NULL) AND (body IS NULL) = (idempotency_key IS NULL))
);

CREATE INDEX idx_notification_deliveries_pending
  ON notification_deliveries(next_attempt_at) WHERE status = 'pending';

CREATE INDEX idx_notification_deliveries_created ON notification_deliveries(created_at);

-- Facts already included in a summary. A fact is released if that summary is never accepted.
CREATE TABLE notification_items (
  household_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  delivery_id TEXT NOT NULL REFERENCES notification_deliveries(id) ON DELETE CASCADE,
  PRIMARY KEY (household_id, user_id, item_key)
) WITHOUT ROWID;

CREATE INDEX idx_notification_items_delivery ON notification_items(delivery_id);

-- Corrections are read by date across a household.
CREATE INDEX idx_expense_history_occurred ON expense_history(occurred_at);
