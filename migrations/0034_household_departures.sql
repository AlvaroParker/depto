-- Leaving a household and settling afterwards.
--
-- A departure is the last day someone says a person lived in the household. It is not when their
-- access ended: participants.left_at still says that, and one can happen long before the other.
-- Nothing is backfilled, because nobody stated that day for anyone who already left.
--
-- Bills and adjustments are proposals until everyone with a part in them agrees. Agreeing turns them
-- into an ordinary expense, so balances, transfers and statements keep a single source of truth.
--
-- No row changes and nothing is removed. The triggers on existing tables only reject changes to
-- expenses that an agreement created, and no earlier Worker can create one. They never write: D1
-- counts trigger writes in meta.changes, which earlier Workers compare with 1. The view
-- settlement_blockers of 0033 is replaced, with the same columns, so that someone who left can still
-- agree to undo a settlement they were part of. See docs/departures.md and docs/settlements.md.

CREATE TABLE departures (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE RESTRICT,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  -- participants.joined_at of the stay that ends. Someone can return and leave again.
  member_since TEXT NOT NULL,
  -- The last day in the household, as stated. It can be in the future.
  departure_on TEXT NOT NULL
    CHECK (departure_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  opened_by TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  opened_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  cancelled_by TEXT REFERENCES participants(id) ON DELETE RESTRICT,
  cancelled_at TEXT,
  -- Copied from participants.left_at when the person returns, because joining again clears it.
  access_ended_at TEXT,
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL))
);

CREATE UNIQUE INDEX idx_departures_live_stay
  ON departures(participant_id, member_since)
  WHERE cancelled_at IS NULL;

CREATE INDEX idx_departures_household ON departures(household_id, departure_on DESC);

-- Every day that was stated, by whom, and when.
CREATE TABLE departure_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  departure_id TEXT NOT NULL REFERENCES departures(id),
  actor_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  occurred_at TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('opened', 'date_changed', 'cancelled')),
  before_on TEXT,
  after_on TEXT
);

CREATE INDEX idx_departure_events_departure ON departure_events(departure_id, id);

-- A bill of the last period or an agreed adjustment. Its terms never change: revising one closes it
-- and proposes another that replaces it.
CREATE TABLE departure_charges (
  id TEXT PRIMARY KEY,
  departure_id TEXT NOT NULL REFERENCES departures(id),
  kind TEXT NOT NULL CHECK (kind IN ('bill', 'adjustment')),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 120),
  -- Who paid, and so who is owed. Null while a bill that has not arrived has no payer yet.
  creditor_id TEXT REFERENCES participants(id) ON DELETE RESTRICT,
  -- Null for a bill that has not arrived. Such a charge has no parts and nobody can agree to it.
  total_minor INTEGER CHECK (total_minor > 0),
  -- A bill covers these days, both included.
  period_start TEXT CHECK (period_start GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  period_end TEXT CHECK (period_end GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  -- The proration that was proposed, and the departure day it used.
  departure_on TEXT CHECK (departure_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  days_present INTEGER,
  days_total INTEGER,
  people_count INTEGER,
  -- A bill states its expense's date and category. An adjustment is dated the day it is agreed.
  expense_on TEXT CHECK (expense_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  kind_id TEXT REFERENCES expense_kinds(id),
  proposed_by TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  proposed_at TEXT NOT NULL,
  -- Identifies the request, so that repeating it finds the first one.
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  replaces_id TEXT REFERENCES departure_charges(id),
  closed_by TEXT REFERENCES participants(id) ON DELETE RESTRICT,
  closed_at TEXT,
  close_reason TEXT CHECK (close_reason IN ('declined', 'withdrawn', 'replaced')),
  applied_at TEXT,
  expense_id TEXT UNIQUE REFERENCES expenses(id),
  UNIQUE (proposed_by, request_key),
  CHECK ((closed_at IS NULL) = (closed_by IS NULL) AND (closed_at IS NULL) = (close_reason IS NULL)),
  CHECK ((applied_at IS NULL) = (expense_id IS NULL)),
  CHECK (applied_at IS NULL OR closed_at IS NULL),
  CHECK (total_minor IS NULL OR (creditor_id IS NOT NULL AND kind_id IS NOT NULL)),
  CHECK ((kind = 'bill') = (period_start IS NOT NULL AND period_end IS NOT NULL)),
  CHECK (period_end >= period_start),
  CHECK (kind = 'bill' OR total_minor IS NOT NULL),
  CHECK ((kind = 'bill' AND total_minor IS NOT NULL) = (departure_on IS NOT NULL
    AND expense_on IS NOT NULL AND people_count IS NOT NULL AND days_total IS NOT NULL
    AND days_present IS NOT NULL)),
  CHECK (days_present BETWEEN 1 AND days_total),
  CHECK (people_count >= 2)
);

CREATE INDEX idx_departure_charges_departure ON departure_charges(departure_id, proposed_at);

CREATE UNIQUE INDEX idx_departure_charges_replaces
  ON departure_charges(replaces_id)
  WHERE replaces_id IS NOT NULL;

-- What each person would take on, and when they agreed. The creditor always has a row, even for
-- zero, because being owed something is also part of the agreement.
CREATE TABLE departure_charge_parts (
  charge_id TEXT NOT NULL REFERENCES departure_charges(id),
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  agreed_at TEXT,
  PRIMARY KEY (charge_id, participant_id)
);

CREATE INDEX idx_departure_charge_parts_person ON departure_charge_parts(participant_id);

-- What was pending when someone closed their accounts, exactly as they reviewed it.
CREATE TABLE departure_statements (
  id TEXT PRIMARY KEY,
  departure_id TEXT NOT NULL REFERENCES departures(id),
  number INTEGER NOT NULL CHECK (number > 0),
  review_token TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  issued_by TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  issued_at TEXT NOT NULL,
  UNIQUE (departure_id, number),
  UNIQUE (departure_id, review_token)
);

CREATE TRIGGER departures_insert_guard BEFORE INSERT ON departures
WHEN NEW.version <> 1 OR NEW.cancelled_at IS NOT NULL OR NEW.access_ended_at IS NOT NULL
  OR NEW.opened_by IS NOT (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
  OR NOT EXISTS (
    SELECT 1 FROM participants p
    WHERE p.id = NEW.participant_id AND p.household_id = NEW.household_id
      AND p.user_id IS NOT NULL AND p.joined_at = NEW.member_since
  )
BEGIN
  SELECT RAISE(ABORT, 'departure_changed');
END;

CREATE TRIGGER departures_identity_immutable
BEFORE UPDATE OF id, household_id, participant_id, member_since, opened_by, opened_at ON departures
BEGIN
  SELECT RAISE(ABORT, 'departure identity cannot change');
END;

CREATE TRIGGER departures_update_guard
BEFORE UPDATE OF departure_on, version, cancelled_at, cancelled_by ON departures
WHEN OLD.cancelled_at IS NOT NULL OR NEW.version <> OLD.version + 1
  OR NOT EXISTS (SELECT 1 FROM expense_history_actor WHERE singleton = 1)
BEGIN
  SELECT RAISE(ABORT, 'departure_changed');
END;

CREATE TRIGGER departures_no_delete BEFORE DELETE ON departures
BEGIN
  SELECT RAISE(ABORT, 'departures are never deleted');
END;

CREATE TRIGGER departure_events_no_update BEFORE UPDATE ON departure_events
BEGIN
  SELECT RAISE(ABORT, 'departure history cannot change');
END;

CREATE TRIGGER departure_events_no_delete BEFORE DELETE ON departure_events
BEGIN
  SELECT RAISE(ABORT, 'departure history cannot change');
END;

CREATE TRIGGER departure_charges_insert_guard BEFORE INSERT ON departure_charges
WHEN NEW.closed_at IS NOT NULL OR NEW.applied_at IS NOT NULL
  OR NEW.proposed_by IS NOT (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
  OR NOT EXISTS (
    SELECT 1 FROM departures d
    WHERE d.id = NEW.departure_id AND d.cancelled_at IS NULL
      AND (NEW.departure_on IS NULL OR NEW.departure_on = d.departure_on)
      AND (NEW.creditor_id IS NULL OR EXISTS (
        SELECT 1 FROM participants p
        WHERE p.id = NEW.creditor_id AND p.household_id = d.household_id))
      AND (NEW.kind_id IS NULL OR EXISTS (
        SELECT 1 FROM expense_kinds k
        WHERE k.id = NEW.kind_id AND k.household_id = d.household_id))
  )
  OR (NEW.replaces_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM departure_charges old
    WHERE old.id = NEW.replaces_id AND old.departure_id = NEW.departure_id
      AND old.close_reason = 'replaced'
  ))
BEGIN
  SELECT RAISE(ABORT, 'departure_changed');
END;

CREATE TRIGGER departure_charges_terms_immutable
BEFORE UPDATE OF id, departure_id, kind, label, creditor_id, total_minor, period_start, period_end,
  departure_on, days_present, days_total, people_count, expense_on, kind_id, proposed_by,
  proposed_at, request_key, request_hash, replaces_id ON departure_charges
BEGIN
  SELECT RAISE(ABORT, 'proposed terms cannot change');
END;

CREATE TRIGGER departure_charges_no_delete BEFORE DELETE ON departure_charges
BEGIN
  SELECT RAISE(ABORT, 'proposals are never deleted');
END;

CREATE TRIGGER departure_charges_close_guard
BEFORE UPDATE OF closed_at, closed_by, close_reason ON departure_charges
WHEN OLD.closed_at IS NOT NULL OR OLD.applied_at IS NOT NULL
  OR NEW.closed_by IS NOT (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
BEGIN
  SELECT RAISE(ABORT, 'departure_changed');
END;

-- Parts arrive with their proposal, before anyone agrees.
CREATE TRIGGER departure_charge_parts_insert_guard BEFORE INSERT ON departure_charge_parts
WHEN NEW.agreed_at IS NOT NULL
  OR EXISTS (
    SELECT 1 FROM departure_charge_parts p
    WHERE p.charge_id = NEW.charge_id AND p.agreed_at IS NOT NULL
  )
  OR NOT EXISTS (
    SELECT 1 FROM departure_charges c
    JOIN departures d ON d.id = c.departure_id
    JOIN participants p ON p.id = NEW.participant_id AND p.household_id = d.household_id
    WHERE c.id = NEW.charge_id AND c.total_minor IS NOT NULL
      AND c.proposed_by = (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
      AND c.proposed_at = (SELECT occurred_at FROM expense_history_actor WHERE singleton = 1)
  )
BEGIN
  SELECT RAISE(ABORT, 'departure_changed');
END;

CREATE TRIGGER departure_charge_parts_immutable
BEFORE UPDATE OF charge_id, participant_id, amount_minor ON departure_charge_parts
BEGIN
  SELECT RAISE(ABORT, 'proposed terms cannot change');
END;

CREATE TRIGGER departure_charge_parts_no_delete BEFORE DELETE ON departure_charge_parts
BEGIN
  SELECT RAISE(ABORT, 'proposed terms cannot change');
END;

-- Each person agrees once and only for themselves, to parts that add up, include the person who
-- leaves and the creditor, and still use the day that person is said to have left.
CREATE TRIGGER departure_agreement_guard BEFORE UPDATE OF agreed_at ON departure_charge_parts
WHEN OLD.agreed_at IS NOT NULL OR NEW.agreed_at IS NULL
  OR NEW.participant_id IS NOT (
    SELECT participant_id FROM expense_history_actor WHERE singleton = 1
  )
  OR NOT EXISTS (
    SELECT 1 FROM departure_charges c
    JOIN departures d ON d.id = c.departure_id AND d.cancelled_at IS NULL
    WHERE c.id = NEW.charge_id AND c.closed_at IS NULL AND c.applied_at IS NULL
      AND (c.departure_on IS NULL OR c.departure_on = d.departure_on)
      AND c.total_minor = (
        SELECT SUM(p.amount_minor) FROM departure_charge_parts p WHERE p.charge_id = c.id)
      AND (SELECT COUNT(*) FROM departure_charge_parts p
           WHERE p.charge_id = c.id AND p.participant_id IN (d.participant_id, c.creditor_id))
        = CASE WHEN d.participant_id = c.creditor_id THEN 1 ELSE 2 END
  )
BEGIN
  SELECT RAISE(ABORT, 'departure_changed');
END;

-- An agreement takes effect only when everyone agreed, as an expense with exactly those parts.
CREATE TRIGGER departure_charges_apply_guard
BEFORE UPDATE OF applied_at, expense_id ON departure_charges
WHEN OLD.applied_at IS NOT NULL OR OLD.closed_at IS NOT NULL OR NEW.applied_at IS NULL
  OR NOT EXISTS (SELECT 1 FROM departure_charge_parts p WHERE p.charge_id = NEW.id)
  OR EXISTS (
    SELECT 1 FROM departure_charge_parts p WHERE p.charge_id = NEW.id AND p.agreed_at IS NULL
  )
  OR NOT EXISTS (
    SELECT 1 FROM expenses e
    JOIN departures d ON d.id = NEW.departure_id AND d.household_id = e.household_id
    WHERE e.id = NEW.expense_id AND e.deleted_at IS NULL
      AND e.amount_minor = NEW.total_minor AND e.paid_by_participant_id = NEW.creditor_id
      AND e.currency = 'CLP' AND e.split_mode = 'custom' AND e.kind_id = NEW.kind_id
      AND (NEW.expense_on IS NULL OR e.expense_date = NEW.expense_on)
  )
  OR (SELECT COUNT(*) FROM expense_shares s WHERE s.expense_id = NEW.expense_id) <>
     (SELECT COUNT(*) FROM departure_charge_parts p WHERE p.charge_id = NEW.id)
  OR EXISTS (
    SELECT 1 FROM departure_charge_parts p
    LEFT JOIN expense_shares s
      ON s.expense_id = NEW.expense_id AND s.participant_id = p.participant_id
    WHERE p.charge_id = NEW.id AND (s.share_amount_minor IS NOT p.amount_minor
      OR s.paid_to_participant_id IS NOT NULLIF(NEW.creditor_id, p.participant_id))
  )
BEGIN
  SELECT RAISE(ABORT, 'departure_changed');
END;

CREATE TRIGGER departure_statements_insert_guard BEFORE INSERT ON departure_statements
WHEN NEW.issued_by IS NOT (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
  OR NOT EXISTS (
    SELECT 1 FROM departures d WHERE d.id = NEW.departure_id AND d.cancelled_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'departure_changed');
END;

CREATE TRIGGER departure_statements_no_update BEFORE UPDATE ON departure_statements
BEGIN
  SELECT RAISE(ABORT, 'final statements cannot change');
END;

CREATE TRIGGER departure_statements_no_delete BEFORE DELETE ON departure_statements
BEGIN
  SELECT RAISE(ABORT, 'final statements cannot change');
END;

-- People agreed to these amounts, some of them without access to the household anymore. Nobody can
-- change them alone. A mistake is corrected with another agreed adjustment.
CREATE TRIGGER departure_expense_agreed
BEFORE UPDATE OF amount_minor, currency, expense_date, split_mode, paid_by_participant_id, deleted_at
ON expenses
WHEN (NEW.amount_minor IS NOT OLD.amount_minor
    OR NEW.currency IS NOT OLD.currency
    OR NEW.expense_date IS NOT OLD.expense_date
    OR NEW.split_mode IS NOT OLD.split_mode
    OR NEW.paid_by_participant_id IS NOT OLD.paid_by_participant_id
    OR NEW.deleted_at IS NOT OLD.deleted_at)
  AND EXISTS (SELECT 1 FROM departure_charges c WHERE c.expense_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'departure_agreed_expense');
END;

CREATE TRIGGER departure_share_agreed_insert BEFORE INSERT ON expense_shares
WHEN EXISTS (SELECT 1 FROM departure_charges c WHERE c.expense_id = NEW.expense_id)
BEGIN
  SELECT RAISE(ABORT, 'departure_agreed_expense');
END;

CREATE TRIGGER departure_share_agreed_update
BEFORE UPDATE OF expense_id, participant_id, paid_to_participant_id, share_amount_minor
ON expense_shares
WHEN (NEW.expense_id IS NOT OLD.expense_id OR NEW.participant_id IS NOT OLD.participant_id
    OR NEW.paid_to_participant_id IS NOT OLD.paid_to_participant_id
    OR NEW.share_amount_minor IS NOT OLD.share_amount_minor)
  AND EXISTS (SELECT 1 FROM departure_charges c WHERE c.expense_id IN (OLD.expense_id, NEW.expense_id))
BEGIN
  SELECT RAISE(ABORT, 'departure_agreed_expense');
END;

CREATE TRIGGER departure_share_agreed_delete BEFORE DELETE ON expense_shares
WHEN EXISTS (SELECT 1 FROM departure_charges c WHERE c.expense_id = OLD.expense_id)
BEGIN
  SELECT RAISE(ABORT, 'departure_agreed_expense');
END;

-- Keep the 0033 financial checks. Only an agreement already applied can require a former
-- signer's consent. A departure after proposal invalidates the pending request instead.
DROP TRIGGER settlement_participants_insert_guard;

CREATE TRIGGER settlement_participants_insert_guard BEFORE INSERT ON settlement_participants
WHEN NEW.agreed_at IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM settlements a
    JOIN participants m ON m.id = NEW.participant_id AND m.household_id = a.household_id
    JOIN households h ON h.id = m.household_id
    JOIN app_users u ON u.id = m.user_id AND u.disabled_at IS NULL
    WHERE a.id = NEW.settlement_id AND a.applied_at IS NULL AND a.closed_at IS NULL
      AND m.joined_at IS NEW.joined_at
      AND ((m.active = 1 AND h.archived_at IS NULL)
        OR (a.kind = 'reversal' AND COALESCE(m.left_at, h.archived_at) <= a.proposed_at))
  )
  OR EXISTS (
    SELECT 1 FROM settlement_participants p
    WHERE p.settlement_id = NEW.settlement_id AND p.agreed_at IS NOT NULL
  )
  OR EXISTS (
    SELECT 1 FROM settlements a
    WHERE a.id = NEW.settlement_id AND a.kind = 'reversal' AND NOT EXISTS (
      SELECT 1 FROM settlement_participants original
      WHERE original.settlement_id = a.reverses_id AND original.participant_id = NEW.participant_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'settlement_invalid');
END;

DROP VIEW settlement_blockers;

CREATE VIEW settlement_blockers AS
SELECT a.household_id, a.id AS settlement_id, 'expense_changed' AS reason, l.share_id,
       NULL AS participant_id
FROM settlements a
JOIN settlement_lines l ON l.settlement_id = a.id
LEFT JOIN expense_shares s ON s.id = l.share_id
LEFT JOIN expenses e ON e.id = s.expense_id
WHERE a.applied_at IS NULL AND a.closed_at IS NULL
  AND (e.id IS NOT l.expense_id OR e.household_id IS NOT a.household_id
    OR e.deleted_at IS NOT NULL OR e.currency IS NOT 'CLP' OR e.version IS NOT l.expense_version
    OR s.participant_id IS NOT l.debtor_id OR s.paid_to_participant_id IS NOT l.creditor_id
    OR e.paid_by_participant_id IS NOT l.creditor_id
    OR s.status IS NOT 'pending' OR s.remaining_minor IS NOT l.owed_minor)
UNION ALL
SELECT a.household_id, a.id, 'uncovered_payment', l.share_id, NULL
FROM settlements a
JOIN settlement_lines l ON l.settlement_id = COALESCE(a.reverses_id, a.id)
JOIN expense_share_coverage c ON c.share_id = l.share_id
WHERE a.applied_at IS NULL AND a.closed_at IS NULL AND c.uncovered_minor <> 0
UNION ALL
SELECT a.household_id, a.id, 'inconsistent_parties', l.share_id, NULL
FROM settlements a
JOIN settlement_lines l ON l.settlement_id = COALESCE(a.reverses_id, a.id)
JOIN expense_shares s ON s.id = l.share_id
WHERE a.applied_at IS NULL AND a.closed_at IS NULL AND EXISTS (
  SELECT 1 FROM reimbursement_allocations x
  JOIN reimbursements r ON r.id = x.reimbursement_id
  WHERE x.share_id = s.id AND x.reversed_at IS NULL
    AND (r.debtor_id <> s.participant_id OR r.creditor_id IS NOT s.paid_to_participant_id
      OR r.household_id IS NOT a.household_id)
)
UNION ALL
SELECT a.household_id, a.id, 'member_inactive', NULL, p.participant_id
FROM settlements a
JOIN settlement_participants p ON p.settlement_id = a.id
WHERE a.applied_at IS NULL AND a.closed_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM participants m
  JOIN households h ON h.id = m.household_id
  JOIN app_users u ON u.id = m.user_id AND u.disabled_at IS NULL
  WHERE m.id = p.participant_id AND m.household_id = a.household_id AND m.joined_at IS p.joined_at
    AND ((m.active = 1 AND h.archived_at IS NULL)
      OR (a.kind = 'reversal' AND COALESCE(m.left_at, h.archived_at) <= a.proposed_at))
)
UNION ALL
SELECT a.household_id, a.id, 'incomplete_terms', NULL, NULL
FROM settlements a
LEFT JOIN settlement_redirects d ON d.settlement_id = a.id
WHERE a.applied_at IS NULL AND a.closed_at IS NULL AND (
  (a.kind = 'offset' AND (
    (SELECT COUNT(*) FROM settlement_lines l WHERE l.settlement_id = a.id) < 2
    OR (d.settlement_id IS NULL AND
      (SELECT l.creditor_id FROM settlement_lines l WHERE l.settlement_id = a.id
        ORDER BY l.step DESC LIMIT 1)
      IS NOT (SELECT l.debtor_id FROM settlement_lines l WHERE l.settlement_id = a.id AND l.step = 1))
    OR EXISTS (
      SELECT debtor_id FROM settlement_lines WHERE settlement_id = a.id
      UNION SELECT d.recipient_id WHERE d.recipient_id IS NOT NULL
      EXCEPT SELECT participant_id FROM settlement_participants WHERE settlement_id = a.id
    )
    OR EXISTS (
      SELECT participant_id FROM settlement_participants WHERE settlement_id = a.id
      EXCEPT SELECT debtor_id FROM settlement_lines WHERE settlement_id = a.id
      EXCEPT SELECT d.recipient_id
    )
  ))
  OR (a.kind = 'reversal' AND (
    EXISTS (
      SELECT participant_id FROM settlement_participants WHERE settlement_id = a.reverses_id
      EXCEPT SELECT participant_id FROM settlement_participants WHERE settlement_id = a.id
    )
    OR EXISTS (
      SELECT participant_id FROM settlement_participants WHERE settlement_id = a.id
      EXCEPT SELECT participant_id FROM settlement_participants WHERE settlement_id = a.reverses_id
    )
  ))
  OR NOT EXISTS (
    SELECT 1 FROM settlement_participants p
    WHERE p.settlement_id = a.id AND p.participant_id = a.proposed_by
  )
);
