-- Drafts are unpublished work. They live outside the ledger tables, so balances, payments, reports,
-- and expense history cannot read one. Only publishing writes an expense, in the same transaction
-- that closes the draft.
CREATE TABLE expense_drafts (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE RESTRICT,
  created_by_user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  -- Lets a client retry a creation whose response it never received.
  creation_key TEXT,
  creation_hash TEXT,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'household')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'published', 'discarded')),
  version INTEGER NOT NULL DEFAULT 1 CONSTRAINT current_expense_draft CHECK (version > 0),
  -- Correlates a lost PATCH response with this exact revision for its author.
  last_edit_id TEXT,
  content TEXT NOT NULL CHECK (json_valid(content)),
  receipt_object_key TEXT UNIQUE,
  receipt_filename TEXT,
  receipt_content_type TEXT,
  receipt_size_bytes INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by_user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  closed_at TEXT,
  closed_by_user_id TEXT REFERENCES app_users(id) ON DELETE RESTRICT,
  published_expense_id TEXT UNIQUE REFERENCES expenses(id) ON DELETE RESTRICT,
  CHECK ((creation_key IS NULL) = (creation_hash IS NULL)),
  CHECK ((status = 'open') = (closed_at IS NULL)),
  CHECK ((closed_at IS NULL) = (closed_by_user_id IS NULL)),
  CHECK ((status = 'published') = (published_expense_id IS NOT NULL)),
  CHECK (
    (receipt_object_key IS NULL) = (receipt_filename IS NULL)
    AND (receipt_object_key IS NULL) = (receipt_content_type IS NULL)
    AND (receipt_object_key IS NULL) = (receipt_size_bytes IS NULL)
  ),
  -- Publishing hands the file to the expense and discarding deletes it. A file has one owner.
  CHECK (status = 'open' OR receipt_object_key IS NULL)
);

CREATE INDEX idx_expense_drafts_household
  ON expense_drafts(household_id, status, updated_at DESC);

CREATE UNIQUE INDEX idx_expense_drafts_creation
  ON expense_drafts(household_id, created_by_user_id, creation_key)
  WHERE creation_key IS NOT NULL;

-- File cleanup looks up whether an expense still uses an object before deleting it.
CREATE INDEX idx_expenses_receipt_object
  ON expenses(receipt_object_key)
  WHERE receipt_object_key IS NOT NULL;

-- A published or discarded draft never changes again, so it cannot be published twice.
CREATE TRIGGER expense_drafts_closed_immutable
BEFORE UPDATE ON expense_drafts
FOR EACH ROW
WHEN OLD.status <> 'open'
BEGIN
  SELECT RAISE(ABORT, 'expense draft is closed');
END;

CREATE TRIGGER expense_drafts_identity_immutable
BEFORE UPDATE OF household_id, created_by_user_id ON expense_drafts
FOR EACH ROW
WHEN NEW.household_id IS NOT OLD.household_id
  OR NEW.created_by_user_id IS NOT OLD.created_by_user_id
BEGIN
  SELECT RAISE(ABORT, 'expense drafts cannot change household or creator');
END;

CREATE TRIGGER expense_drafts_same_household_publication
BEFORE UPDATE OF published_expense_id ON expense_drafts
FOR EACH ROW
WHEN NEW.published_expense_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM expenses
    WHERE id = NEW.published_expense_id AND household_id = NEW.household_id
  )
BEGIN
  SELECT RAISE(ABORT, 'a draft must be published within its household');
END;
