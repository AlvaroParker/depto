-- A NULL owner denotes the shared limit. A personal limit belongs to a membership.
CREATE TABLE monthly_budgets (
  household_id TEXT NOT NULL REFERENCES households(id),
  period TEXT NOT NULL CHECK (period GLOB '[1-9][0-9][0-9][0-9]-[0-1][0-9]' AND substr(period,6) BETWEEN '01' AND '12'),
  kind_id TEXT NOT NULL REFERENCES expense_kinds(id),
  owner_id TEXT REFERENCES participants(id),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor BETWEEN 0 AND 9007199254740991),
  revision TEXT NOT NULL PRIMARY KEY,
  updated_by TEXT NOT NULL REFERENCES app_users(id),
  updated_at TEXT NOT NULL,
  UNIQUE (household_id, period, owner_id, kind_id)
);

-- SQLite allows repeated NULLs in a composite UNIQUE constraint.
CREATE UNIQUE INDEX monthly_budgets_shared ON monthly_budgets (household_id, period, kind_id)
WHERE owner_id IS NULL;
