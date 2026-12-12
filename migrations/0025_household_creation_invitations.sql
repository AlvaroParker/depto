-- Single-use links that let someone without an account create their own household.
--
-- The operator issues them from the command line, so no account or household owns them. They stay
-- separate from `household_invitations`, which always join an existing household and carry the
-- authority of the admin who sent them. Only the SHA-256 hash of each random token is stored.
--
-- Additive only: earlier Workers never read this table.

CREATE TABLE household_creation_invitations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 43),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > created_at),
  revoked_at TEXT,
  used_at TEXT,
  created_household_id TEXT,
  CHECK ((used_at IS NULL) = (created_household_id IS NULL)),
  CHECK (used_at IS NULL OR revoked_at IS NULL),
  FOREIGN KEY (created_household_id) REFERENCES households(id) ON DELETE RESTRICT
);
