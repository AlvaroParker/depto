-- Verified email, one-time account links, and one server-side record per browser session.
--
-- Everything here is additive. The previous application version ignores these tables and columns,
-- so it keeps working between this migration and the next deployment, and after a rollback.

-- The address this account proved it controls. It counts only while it equals `email`, so an email
-- change made by any application version leaves the new address unverified. Existing addresses were
-- typed by people and never checked, so nobody starts verified.
ALTER TABLE app_users ADD COLUMN verified_email TEXT COLLATE NOCASE;

ALTER TABLE app_users ADD COLUMN email_verified_at TEXT;

-- Only a hash of each link's secret is stored. A link is bound to the address it was sent to and to
-- the account's session version, so changing the email or the password voids it without a cleanup.
CREATE TABLE account_email_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('verify_email', 'reset_password')),
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL COLLATE NOCASE,
  session_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- Set when the link was used or stopped being valid before its expiry.
  closed_at TEXT,
  FOREIGN KEY (user_id) REFERENCES app_users(id) ON DELETE CASCADE
);

CREATE INDEX idx_account_email_tokens_user
  ON account_email_tokens(user_id, purpose, created_at);

CREATE INDEX idx_account_email_tokens_expiry ON account_email_tokens(expires_at);

-- The session cookie names one of these rows and works only while the row is current. Sessions
-- keep a short device description instead of the full user agent, and no address or location.
CREATE TABLE account_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_version INTEGER NOT NULL,
  device_label TEXT NOT NULL CHECK (length(device_label) BETWEEN 1 AND 80),
  remembered INTEGER NOT NULL DEFAULT 0 CHECK (remembered IN (0, 1)),
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ended_at TEXT,
  FOREIGN KEY (user_id) REFERENCES app_users(id) ON DELETE CASCADE
);

CREATE INDEX idx_account_sessions_user ON account_sessions(user_id, ended_at, expires_at);

CREATE INDEX idx_account_sessions_expiry ON account_sessions(expires_at);

-- Counts recovery requests by hashed client address and by hashed username or email, whether or not
-- an account exists for them.
CREATE TABLE account_rate_limits (
  operation TEXT NOT NULL CHECK (operation IN ('recovery_address', 'recovery_identifier')),
  key_hash TEXT NOT NULL,
  attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
  window_started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (operation, key_hash)
);

CREATE INDEX idx_account_rate_limits_cleanup ON account_rate_limits(updated_at);
