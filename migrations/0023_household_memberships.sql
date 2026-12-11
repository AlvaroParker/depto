-- Households replace the deployment-wide root/admin/user role model.
--
-- Each participant row is now a household membership: it is the account's financial identity in
-- one household and carries that account's role there. Historical participants without an account
-- keep their rows so old expenses and payments still resolve.
--
-- D1 always enforces foreign keys, and tables referenced with ON DELETE RESTRICT cannot be rebuilt.
-- Retired columns are therefore renamed rather than dropped, and per-household uniqueness moves to
-- new indexes on new columns.

CREATE TABLE households (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  created_by_user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY (created_by_user_id) REFERENCES app_users(id) ON DELETE RESTRICT
);

-- An empty installation gets no household. Its first account creates one during setup.
INSERT INTO households (id, name, created_by_user_id, created_at, updated_at, archived_at)
SELECT
  'household-initial',
  'Casa',
  (SELECT id FROM app_users WHERE role = 'root' LIMIT 1),
  COALESCE(
    (SELECT MIN(created_at) FROM app_users),
    (SELECT MIN(created_at) FROM participants),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  ),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  NULL
WHERE EXISTS (SELECT 1 FROM app_users) OR EXISTS (SELECT 1 FROM participants);

-- Records how each pre-existing account entered the initial household, for rollout verification.
CREATE TABLE household_migration_accounts (
  user_id TEXT PRIMARY KEY,
  former_role TEXT NOT NULL CHECK (former_role IN ('root', 'admin', 'user')),
  former_participant_id TEXT,
  participant_id TEXT NOT NULL,
  migrated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES app_users(id) ON DELETE RESTRICT
);

INSERT INTO household_migration_accounts
  (user_id, former_role, former_participant_id, participant_id, migrated_at)
SELECT
  id,
  role,
  participant_id,
  -- Random IDs cannot collide with any historical participant row.
  CASE
    WHEN role = 'user' AND participant_id IS NOT NULL THEN participant_id
    ELSE lower(hex(randomblob(16)))
  END,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM app_users;

DROP TRIGGER IF EXISTS app_users_prevent_root_delete;

DROP TRIGGER IF EXISTS app_users_prevent_root_mutation;

DROP TRIGGER IF EXISTS app_users_validate_participant_insert;

DROP TRIGGER IF EXISTS app_users_validate_participant_update;

DROP TRIGGER IF EXISTS app_users_sync_participant_insert;

DROP TRIGGER IF EXISTS app_users_sync_participant_update;

DROP TRIGGER IF EXISTS app_users_sync_participant_delete;

DROP INDEX IF EXISTS idx_app_users_single_root;

ALTER TABLE participants ADD COLUMN household_id TEXT
  REFERENCES households(id) ON DELETE RESTRICT;

ALTER TABLE participants ADD COLUMN user_id TEXT
  REFERENCES app_users(id) ON DELETE RESTRICT;

ALTER TABLE participants ADD COLUMN role TEXT
  CHECK (
    (user_id IS NULL AND role IS NULL)
    OR (user_id IS NOT NULL AND role IS NOT NULL AND role IN ('admin', 'member'))
  );

ALTER TABLE participants ADD COLUMN joined_at TEXT;

ALTER TABLE participants ADD COLUMN left_at TEXT;

UPDATE participants SET household_id = 'household-initial';

-- Every pre-existing account becomes an admin. Regular accounts keep their participant and history.
UPDATE participants
SET
  user_id = (
    SELECT m.user_id FROM household_migration_accounts m
    WHERE m.participant_id = participants.id AND m.former_role = 'user'
  ),
  role = 'admin',
  joined_at = (
    SELECT u.created_at FROM household_migration_accounts m
    JOIN app_users u ON u.id = m.user_id
    WHERE m.participant_id = participants.id AND m.former_role = 'user'
  )
WHERE id IN (
  SELECT participant_id FROM household_migration_accounts WHERE former_role = 'user'
);

-- A participant without an account has no one who can act for it. It keeps its history but leaves
-- the roster, so new expenses cannot charge it.
UPDATE participants
SET active = 0, left_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE user_id IS NULL AND active = 1;

-- Former root and admin accounts never had a participant. Give each one a new participant with no
-- history. Disabled accounts stay disabled and, as before, are excluded from new splits.
WITH missing AS (
  SELECT
    m.user_id,
    m.participant_id,
    u.display_name,
    u.created_at,
    u.disabled_at,
    ROW_NUMBER() OVER (ORDER BY u.created_at, u.id) AS position
  FROM household_migration_accounts m
  JOIN app_users u ON u.id = m.user_id
  WHERE m.former_role <> 'user'
),
current_order AS (
  SELECT COALESCE(MAX(sort_order), 0) AS maximum FROM participants
)
INSERT INTO participants
  (id, name, slug, sort_order, active, created_at, updated_at, household_id, user_id, role, joined_at)
SELECT
  missing.participant_id,
  missing.display_name,
  'member-' || missing.participant_id,
  current_order.maximum + missing.position,
  CASE WHEN missing.disabled_at IS NULL THEN 1 ELSE 0 END,
  missing.created_at,
  missing.created_at,
  'household-initial',
  missing.user_id,
  'admin',
  missing.created_at
FROM missing
CROSS JOIN current_order;

-- Email belongs to the account, which may now join several households.
ALTER TABLE app_users ADD COLUMN email TEXT COLLATE NOCASE
  CHECK (
    email IS NULL OR (
      length(email) BETWEEN 3 AND 254
      AND email = lower(trim(email))
    )
  );

UPDATE app_users
SET email = (SELECT p.email FROM participants p WHERE p.user_id = app_users.id);

CREATE UNIQUE INDEX idx_app_users_email
  ON app_users(email)
  WHERE email IS NOT NULL;

-- Historical participants without an account keep their address on the participant row.
UPDATE participants SET email = NULL WHERE user_id IS NOT NULL;

-- The account-to-participant link and the global role now live on the membership.
DROP INDEX IF EXISTS idx_app_users_participant;

UPDATE app_users SET participant_id = NULL, role = 'user';

ALTER TABLE app_users RENAME COLUMN participant_id TO retired_participant_id;

ALTER TABLE app_users RENAME COLUMN role TO retired_role;

-- Browser sessions carry this number; changing the password bumps it and signs out other sessions.
ALTER TABLE app_users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0;

-- Sessions issued before this migration carry no version, which reads as 0. Accounts disabled
-- before the upgrade start at 1, so re-enabling one later does not revive such a session.
UPDATE app_users SET session_version = 1 WHERE disabled_at IS NOT NULL;

CREATE UNIQUE INDEX idx_participants_household_user
  ON participants(household_id, user_id)
  WHERE user_id IS NOT NULL;

CREATE INDEX idx_participants_user_active
  ON participants(user_id, active)
  WHERE user_id IS NOT NULL;

CREATE INDEX idx_participants_household_active
  ON participants(household_id, active, sort_order);

CREATE TRIGGER participants_require_household
BEFORE INSERT ON participants
FOR EACH ROW
WHEN NEW.household_id IS NULL
  OR NOT EXISTS (SELECT 1 FROM households WHERE id = NEW.household_id)
BEGIN
  SELECT RAISE(ABORT, 'participants require a household');
END;

CREATE TRIGGER participants_identity_immutable
BEFORE UPDATE OF household_id, user_id ON participants
FOR EACH ROW
WHEN NEW.household_id IS NOT OLD.household_id
  OR (OLD.user_id IS NOT NULL AND NEW.user_id IS NOT OLD.user_id)
BEGIN
  SELECT RAISE(ABORT, 'membership household and account are immutable');
END;

-- A household keeps at least one enabled admin while it remains active. The trigger runs inside the
-- writing transaction, so concurrent demotions or removals serialize and the later one fails.
CREATE TRIGGER participants_protect_last_admin_update
BEFORE UPDATE OF role, active ON participants
FOR EACH ROW
WHEN OLD.role = 'admin'
  AND OLD.active = 1
  AND (NEW.role IS NOT 'admin' OR NEW.active = 0)
  AND EXISTS (
    SELECT 1 FROM households h WHERE h.id = OLD.household_id AND h.archived_at IS NULL
  )
  AND NOT EXISTS (
    SELECT 1
    FROM participants other
    JOIN app_users u ON u.id = other.user_id
    WHERE other.household_id = OLD.household_id
      AND other.id <> OLD.id
      AND other.role = 'admin'
      AND other.active = 1
      AND u.disabled_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'last_active_admin');
END;

CREATE TRIGGER participants_protect_last_admin_delete
BEFORE DELETE ON participants
FOR EACH ROW
WHEN OLD.role = 'admin'
  AND OLD.active = 1
  AND EXISTS (
    SELECT 1 FROM households h WHERE h.id = OLD.household_id AND h.archived_at IS NULL
  )
  AND NOT EXISTS (
    SELECT 1
    FROM participants other
    JOIN app_users u ON u.id = other.user_id
    WHERE other.household_id = OLD.household_id
      AND other.id <> OLD.id
      AND other.role = 'admin'
      AND other.active = 1
      AND u.disabled_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'last_active_admin');
END;

-- An account alone in a household may be disabled: like leaving, that closes the household.
CREATE TRIGGER app_users_protect_last_admin_disable
BEFORE UPDATE OF disabled_at ON app_users
FOR EACH ROW
WHEN OLD.disabled_at IS NULL
  AND NEW.disabled_at IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM participants mine
    JOIN households h ON h.id = mine.household_id AND h.archived_at IS NULL
    WHERE mine.user_id = OLD.id
      AND mine.role = 'admin'
      AND mine.active = 1
      AND EXISTS (
        SELECT 1
        FROM participants other
        JOIN app_users u ON u.id = other.user_id
        WHERE other.household_id = mine.household_id
          AND other.id <> mine.id
          AND other.active = 1
          AND u.disabled_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM participants other
        JOIN app_users u ON u.id = other.user_id
        WHERE other.household_id = mine.household_id
          AND other.id <> mine.id
          AND other.role = 'admin'
          AND other.active = 1
          AND u.disabled_at IS NULL
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'last_active_admin');
END;

-- Categories belong to one household. The original globally unique columns are retired.
ALTER TABLE expense_kinds RENAME COLUMN name TO retired_name_key;

ALTER TABLE expense_kinds RENAME COLUMN sort_order TO retired_sort_key;

ALTER TABLE expense_kinds ADD COLUMN household_id TEXT
  REFERENCES households(id) ON DELETE RESTRICT;

ALTER TABLE expense_kinds ADD COLUMN name TEXT COLLATE NOCASE
  CHECK (name IS NULL OR length(trim(name)) BETWEEN 1 AND 60);

ALTER TABLE expense_kinds ADD COLUMN sort_order INTEGER
  CHECK (sort_order IS NULL OR sort_order > 0);

UPDATE expense_kinds
SET
  household_id = (SELECT id FROM households WHERE id = 'household-initial'),
  name = retired_name_key,
  sort_order = retired_sort_key;

-- On an empty installation the seeded categories have no household. New households get their own.
DELETE FROM expense_kinds WHERE household_id IS NULL;

-- The retired column stays globally unique. A random filler cannot collide with any legacy name.
UPDATE expense_kinds SET retired_name_key = 'retired-kind:' || lower(hex(randomblob(16)));

CREATE UNIQUE INDEX idx_expense_kinds_household_name
  ON expense_kinds(household_id, name);

CREATE UNIQUE INDEX idx_expense_kinds_household_order
  ON expense_kinds(household_id, sort_order);

CREATE TRIGGER expense_kinds_require_household_insert
BEFORE INSERT ON expense_kinds
FOR EACH ROW
WHEN NEW.household_id IS NULL OR NEW.name IS NULL OR NEW.sort_order IS NULL
BEGIN
  SELECT RAISE(ABORT, 'expense kinds require a household, name, and order');
END;

CREATE TRIGGER expense_kinds_require_household_update
BEFORE UPDATE OF household_id, name, sort_order ON expense_kinds
FOR EACH ROW
WHEN NEW.household_id IS NOT OLD.household_id OR NEW.name IS NULL OR NEW.sort_order IS NULL
BEGIN
  SELECT RAISE(ABORT, 'expense kinds require a household, name, and order');
END;

ALTER TABLE expenses ADD COLUMN household_id TEXT
  REFERENCES households(id) ON DELETE RESTRICT;

-- The backfill is not an edit, so it must not bump versions that clients use for edit previews.
DROP TRIGGER expense_version_updated;

UPDATE expenses SET household_id = 'household-initial';

CREATE TRIGGER expense_version_updated AFTER UPDATE ON expenses
WHEN NEW.version = OLD.version
BEGIN
  UPDATE expenses SET version = version + 1 WHERE id = NEW.id;
END;

CREATE INDEX idx_expenses_household_active
  ON expenses(household_id, deleted_at, expense_date DESC, created_at DESC);

-- This table holds the actor only for the duration of a ledger transaction. A missing
-- membership must abort the entire batch before it can change shares or retry records.
ALTER TABLE expense_history_actor ADD COLUMN participant_id TEXT REFERENCES participants(id)
  CONSTRAINT active_expense_actor CHECK (participant_id IS NOT NULL);

CREATE TRIGGER expenses_same_household_insert
BEFORE INSERT ON expenses
FOR EACH ROW
WHEN NEW.household_id IS NULL
  OR NOT EXISTS (
    SELECT 1 FROM participants
    WHERE id = NEW.paid_by_participant_id AND household_id = NEW.household_id
  )
  OR NOT EXISTS (
    SELECT 1 FROM expense_kinds WHERE id = NEW.kind_id AND household_id = NEW.household_id
  )
BEGIN
  SELECT RAISE(ABORT, 'expense payer and kind must belong to its household');
END;

CREATE TRIGGER expenses_same_household_update
BEFORE UPDATE OF household_id, paid_by_participant_id, kind_id ON expenses
FOR EACH ROW
WHEN NEW.household_id IS NOT OLD.household_id
  OR NOT EXISTS (
    SELECT 1 FROM participants
    WHERE id = NEW.paid_by_participant_id AND household_id = NEW.household_id
  )
  OR NOT EXISTS (
    SELECT 1 FROM expense_kinds WHERE id = NEW.kind_id AND household_id = NEW.household_id
  )
BEGIN
  SELECT RAISE(ABORT, 'expense payer and kind must belong to its household');
END;

CREATE TRIGGER expense_shares_same_household_insert
BEFORE INSERT ON expense_shares
FOR EACH ROW
WHEN NOT EXISTS (
    SELECT 1 FROM expenses e
    JOIN participants p ON p.id = NEW.participant_id AND p.household_id = e.household_id
    WHERE e.id = NEW.expense_id
  )
  OR (
    NEW.paid_to_participant_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM expenses e
      JOIN participants p ON p.id = NEW.paid_to_participant_id AND p.household_id = e.household_id
      WHERE e.id = NEW.expense_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'expense shares must stay within the expense household');
END;

CREATE TRIGGER expense_shares_same_household_update
BEFORE UPDATE OF expense_id, participant_id, paid_to_participant_id ON expense_shares
FOR EACH ROW
WHEN NOT EXISTS (
    SELECT 1 FROM expenses e
    JOIN participants p ON p.id = NEW.participant_id AND p.household_id = e.household_id
    WHERE e.id = NEW.expense_id
  )
  OR (
    NEW.paid_to_participant_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM expenses e
      JOIN participants p ON p.id = NEW.paid_to_participant_id AND p.household_id = e.household_id
      WHERE e.id = NEW.expense_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'expense shares must stay within the expense household');
END;

ALTER TABLE reimbursements ADD COLUMN household_id TEXT
  REFERENCES households(id) ON DELETE RESTRICT;

UPDATE reimbursements SET household_id = 'household-initial';

CREATE INDEX idx_reimbursements_household ON reimbursements(household_id, created_at);

CREATE TRIGGER reimbursements_same_household_insert
BEFORE INSERT ON reimbursements
FOR EACH ROW
WHEN NEW.household_id IS NULL
  OR NOT EXISTS (
    SELECT 1 FROM participants WHERE id = NEW.debtor_id AND household_id = NEW.household_id
  )
  OR NOT EXISTS (
    SELECT 1 FROM participants WHERE id = NEW.creditor_id AND household_id = NEW.household_id
  )
BEGIN
  SELECT RAISE(ABORT, 'reimbursement participants must belong to its household');
END;

CREATE TRIGGER reimbursements_household_immutable
BEFORE UPDATE OF household_id, debtor_id, creditor_id ON reimbursements
FOR EACH ROW
WHEN NEW.household_id IS NOT OLD.household_id
  OR NEW.debtor_id IS NOT OLD.debtor_id
  OR NEW.creditor_id IS NOT OLD.creditor_id
BEGIN
  SELECT RAISE(ABORT, 'reimbursement household and participants are immutable');
END;

CREATE TRIGGER reimbursement_allocations_same_household
BEFORE INSERT ON reimbursement_allocations
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM reimbursements r
  JOIN expenses e ON e.id = NEW.expense_id AND e.household_id = r.household_id
  JOIN expense_shares s ON s.id = NEW.share_id AND s.expense_id = e.id
  WHERE r.id = NEW.reimbursement_id
)
BEGIN
  SELECT RAISE(ABORT, 'reimbursement allocations must stay within the household');
END;

CREATE TRIGGER reimbursement_allocations_targets_immutable
BEFORE UPDATE OF reimbursement_id, expense_id, share_id ON reimbursement_allocations
FOR EACH ROW
WHEN NEW.reimbursement_id IS NOT OLD.reimbursement_id
  OR NEW.expense_id IS NOT OLD.expense_id
  OR NEW.share_id IS NOT OLD.share_id
BEGIN
  SELECT RAISE(ABORT, 'reimbursement allocations cannot change their targets');
END;

-- Recurring rules keep their caller-chosen IDs, now unique within each household.
ALTER TABLE expense_expectations ADD COLUMN household_id TEXT
  REFERENCES households(id) ON DELETE RESTRICT;

ALTER TABLE expense_expectations ADD COLUMN rule_key TEXT;

UPDATE expense_expectations SET household_id = 'household-initial', rule_key = id;

CREATE UNIQUE INDEX idx_expense_expectations_household_rule
  ON expense_expectations(household_id, rule_key);

CREATE INDEX idx_expense_expectations_household_months
  ON expense_expectations(household_id, enabled, start_month, end_month);

CREATE TRIGGER expense_expectations_same_household_insert
BEFORE INSERT ON expense_expectations
FOR EACH ROW
WHEN NEW.household_id IS NULL
  OR NEW.rule_key IS NULL
  OR (
    NEW.payer_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM participants WHERE id = NEW.payer_id AND household_id = NEW.household_id
    )
  )
  OR (
    NEW.kind_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM expense_kinds WHERE id = NEW.kind_id AND household_id = NEW.household_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'recurring rules must stay within their household');
END;

CREATE TRIGGER expense_expectations_same_household_update
BEFORE UPDATE OF household_id, rule_key, payer_id, kind_id ON expense_expectations
FOR EACH ROW
WHEN NEW.household_id IS NOT OLD.household_id
  OR NEW.rule_key IS NOT OLD.rule_key
  OR (
    NEW.payer_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM participants WHERE id = NEW.payer_id AND household_id = NEW.household_id
    )
  )
  OR (
    NEW.kind_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM expense_kinds WHERE id = NEW.kind_id AND household_id = NEW.household_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'recurring rules must stay within their household');
END;

ALTER TABLE household_information_items RENAME COLUMN sort_order TO retired_sort_key;

ALTER TABLE household_information_items ADD COLUMN household_id TEXT
  REFERENCES households(id) ON DELETE RESTRICT;

ALTER TABLE household_information_items ADD COLUMN sort_order INTEGER
  CHECK (sort_order IS NULL OR sort_order > 0);

UPDATE household_information_items
SET household_id = 'household-initial', sort_order = retired_sort_key;

CREATE UNIQUE INDEX idx_household_information_household_order
  ON household_information_items(household_id, sort_order);

CREATE INDEX idx_household_information_household_active
  ON household_information_items(household_id, archived_at, sort_order);

CREATE TRIGGER household_information_require_household
BEFORE INSERT ON household_information_items
FOR EACH ROW
WHEN NEW.household_id IS NULL OR NEW.sort_order IS NULL
BEGIN
  SELECT RAISE(ABORT, 'household information requires a household and order');
END;

CREATE TRIGGER household_information_household_immutable
BEFORE UPDATE OF household_id ON household_information_items
FOR EACH ROW
WHEN NEW.household_id IS NOT OLD.household_id
BEGIN
  SELECT RAISE(ABORT, 'household information cannot move between households');
END;

-- Existing connections keep their scopes and are bound to the initial household.
ALTER TABLE oauth_grants ADD COLUMN household_id TEXT
  REFERENCES households(id) ON DELETE RESTRICT;

UPDATE oauth_grants SET household_id = 'household-initial';

-- Connections of accounts disabled before this migration end now, so re-enabling an account later
-- never revives them.
UPDATE oauth_grants
SET
  revoked_at = (SELECT disabled_at FROM app_users WHERE id = oauth_grants.user_id),
  updated_at = (SELECT disabled_at FROM app_users WHERE id = oauth_grants.user_id)
WHERE revoked_at IS NULL
  AND user_id IN (SELECT id FROM app_users WHERE disabled_at IS NOT NULL);

DROP INDEX IF EXISTS idx_oauth_grants_active_client_user_resource;

CREATE UNIQUE INDEX idx_oauth_grants_active_client_user_household
  ON oauth_grants(client_id, user_id, resource, household_id)
  WHERE revoked_at IS NULL;

CREATE TRIGGER oauth_grants_require_household
BEFORE INSERT ON oauth_grants
FOR EACH ROW
WHEN NEW.household_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'oauth grants require a household');
END;

CREATE TRIGGER oauth_grants_household_immutable
BEFORE UPDATE OF household_id ON oauth_grants
FOR EACH ROW
WHEN NEW.household_id IS NOT OLD.household_id
BEGIN
  SELECT RAISE(ABORT, 'oauth grants cannot move between households');
END;

-- Retry records keep their keys and point at the household where the original request ran.
ALTER TABLE mcp_idempotency_records ADD COLUMN household_id TEXT
  REFERENCES households(id) ON DELETE RESTRICT;

UPDATE mcp_idempotency_records SET household_id = 'household-initial';

CREATE TRIGGER mcp_idempotency_require_household
BEFORE INSERT ON mcp_idempotency_records
FOR EACH ROW
WHEN NEW.household_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'retry records require a household');
END;

CREATE TABLE household_invitations (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_by_user_id TEXT,
  revoked_at TEXT,
  CHECK ((accepted_at IS NULL) = (accepted_by_user_id IS NULL)),
  FOREIGN KEY (household_id) REFERENCES households(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by_user_id) REFERENCES app_users(id) ON DELETE RESTRICT,
  FOREIGN KEY (accepted_by_user_id) REFERENCES app_users(id) ON DELETE RESTRICT
);

CREATE INDEX idx_household_invitations_household
  ON household_invitations(household_id, created_at DESC);

-- A disabled account stops being a current member everywhere, so it cannot join new splits.
-- Its participants and history stay; re-enabling the account does not restore memberships.
-- Households where nobody else remains close, as when the last member leaves.
-- Bumping the session version ends its browser sessions and, through the trigger below, its
-- connected apps and pending invitations, so re-enabling it later revives none of them.
CREATE TRIGGER app_users_disable_ends_memberships
AFTER UPDATE OF disabled_at ON app_users
FOR EACH ROW
WHEN OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL
BEGIN
  UPDATE households SET archived_at = NEW.disabled_at, updated_at = NEW.disabled_at
  WHERE archived_at IS NULL
    AND id IN (SELECT household_id FROM participants WHERE user_id = NEW.id AND active = 1)
    AND NOT EXISTS (
      SELECT 1
      FROM participants other
      JOIN app_users u ON u.id = other.user_id
      WHERE other.household_id = households.id
        AND other.user_id <> NEW.id
        AND other.active = 1
        AND u.disabled_at IS NULL
    );
  UPDATE participants SET active = 0, left_at = NEW.disabled_at, updated_at = NEW.disabled_at
  WHERE user_id = NEW.id AND active = 1;
  UPDATE app_users SET session_version = session_version + 1 WHERE id = NEW.id;
END;

-- A new session version (a password change or a disable) also ends every connected app and every
-- invitation the account sent but nobody has used yet.
CREATE TRIGGER app_users_session_version_revokes_access
AFTER UPDATE OF session_version ON app_users
FOR EACH ROW
WHEN NEW.session_version <> OLD.session_version
BEGIN
  UPDATE oauth_authorization_codes SET revoked_at = COALESCE(NEW.disabled_at, NEW.updated_at)
  WHERE revoked_at IS NULL AND grant_id IN (SELECT id FROM oauth_grants WHERE user_id = NEW.id);
  UPDATE oauth_access_tokens SET revoked_at = COALESCE(NEW.disabled_at, NEW.updated_at)
  WHERE revoked_at IS NULL AND grant_id IN (SELECT id FROM oauth_grants WHERE user_id = NEW.id);
  UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(NEW.disabled_at, NEW.updated_at)
  WHERE revoked_at IS NULL AND grant_id IN (SELECT id FROM oauth_grants WHERE user_id = NEW.id);
  UPDATE oauth_grants
  SET
    revoked_at = COALESCE(NEW.disabled_at, NEW.updated_at),
    updated_at = COALESCE(NEW.disabled_at, NEW.updated_at)
  WHERE user_id = NEW.id AND revoked_at IS NULL;
  UPDATE household_invitations SET revoked_at = COALESCE(NEW.disabled_at, NEW.updated_at)
  WHERE created_by_user_id = NEW.id AND accepted_at IS NULL AND revoked_at IS NULL;
END;
