-- Reimbursements become the household's record of actual transfers.
--
-- Expense shares keep their columns and remain the balance every screen reads. The triggers below
-- derive the transfer behind each payment from the share writes themselves, so a Worker that knows
-- nothing about this ledger keeps working and cannot leave a payment out of it. No write that an
-- earlier Worker makes is rejected. See docs/transfer-ledger.md.
--
-- Older payments get their transfer in this same migration. It applies whole or not at all, so no
-- older payment can be reopened or corrected before the ledger knows about it.

-- Where a transfer came from. 'exact' is an amount someone entered. The others come from marking
-- one share, a reviewed set of shares, or a share of a new expense as already paid.
ALTER TABLE reimbursements ADD COLUMN source TEXT NOT NULL DEFAULT 'exact'
  CHECK (source IN ('exact', 'mark', 'bulk', 'initial'));

-- 'recorded' was captured as it happened. The others were rebuilt later from a paid share, and
-- 'reconstructed_unverified' could have covered more than what is left of it.
ALTER TABLE reimbursements ADD COLUMN evidence TEXT NOT NULL DEFAULT 'recorded'
  CHECK (evidence IN ('recorded', 'reconstructed', 'reconstructed_unverified'));

-- The confirmation may have counted another currency even when only pesos remain documented.
ALTER TABLE reimbursements ADD COLUMN original_currency_uncertain INTEGER NOT NULL DEFAULT 0
  CHECK (original_currency_uncertain IN (0, 1));

-- The day the money moved, when someone stated it. created_at is only when it was recorded.
ALTER TABLE reimbursements ADD COLUMN paid_on TEXT
  CHECK (paid_on IS NULL OR paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]');

ALTER TABLE reimbursements ADD COLUMN voided_at TEXT;

ALTER TABLE reimbursements ADD COLUMN voided_by_user_id TEXT REFERENCES app_users(id);

CREATE INDEX idx_reimbursements_people
  ON reimbursements(household_id, debtor_id, creditor_id);

-- A transfer can return to an expense it was released from, so an allocation needs its own identity.
-- Nothing references this table, which makes it safe to rebuild.
CREATE TABLE reimbursement_allocations_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reimbursement_id TEXT NOT NULL REFERENCES reimbursements(id),
  expense_id TEXT NOT NULL REFERENCES expenses(id),
  share_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  remaining_minor INTEGER NOT NULL CHECK (remaining_minor >= 0),
  reversed_at TEXT,
  reversed_by_user_id TEXT REFERENCES app_users(id),
  -- Null on active allocations and on releases that predate this column.
  release_reason TEXT CHECK (release_reason IN ('reopened', 'released', 'expense_edited', 'voided')),
  -- 1 when marking the whole share as paid applied this amount. It never changes.
  by_mark INTEGER NOT NULL DEFAULT 0 CHECK (by_mark IN (0, 1)),
  -- partial_paid_minor excludes a marked amount, and reopening the share releases it, until another
  -- payment of that share is released or voided. From then on it is one more partial payment.
  counted_as_partial INTEGER NOT NULL DEFAULT 0 CHECK (counted_as_partial IN (0, 1)),
  -- Set on reopened money once the share's amount is edited. Marking the share as paid is then a
  -- new payment, even if it happens to owe the same amount again.
  reuse_closed_at TEXT,
  -- Null when applied together with the transfer. Set when released money was applied again.
  applied_at TEXT,
  applied_by_user_id TEXT REFERENCES app_users(id),
  -- Identifies the reviewed application of released money, so that a retry finds it.
  operation_token TEXT
);

INSERT INTO reimbursement_allocations_next
  (id, reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, reversed_at,
   reversed_by_user_id, applied_at)
SELECT rowid, reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, reversed_at,
       reversed_by_user_id, applied_at
FROM reimbursement_allocations
ORDER BY rowid;

DROP TABLE reimbursement_allocations;

ALTER TABLE reimbursement_allocations_next RENAME TO reimbursement_allocations;

CREATE INDEX idx_reimbursement_allocations_expense ON reimbursement_allocations(expense_id);

CREATE INDEX idx_reimbursement_allocations_share ON reimbursement_allocations(share_id);

CREATE INDEX idx_reimbursement_allocations_transfer
  ON reimbursement_allocations(reimbursement_id);

-- Each transfer's money: applied to live expenses, held by deleted ones that could be restored,
-- or unapplied. Unapplied money never lowers a debt until someone applies it.
CREATE VIEW reimbursement_totals AS
SELECT
  r.id AS reimbursement_id,
  (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
   JOIN expenses e ON e.id = a.expense_id
   WHERE a.reimbursement_id = r.id AND a.reversed_at IS NULL AND e.deleted_at IS NULL)
    AS applied_minor,
  (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
   JOIN expenses e ON e.id = a.expense_id
   WHERE a.reimbursement_id = r.id AND a.reversed_at IS NULL AND e.deleted_at IS NOT NULL)
    AS held_minor,
  CASE WHEN r.voided_at IS NOT NULL THEN 0 ELSE r.amount_minor -
    (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
     WHERE a.reimbursement_id = r.id AND a.reversed_at IS NULL)
  END AS unapplied_minor
FROM reimbursements r;

-- What a share shows as paid minus the transfers that back it. Positive only for payments made
-- before the ledger, until the backfill below, and for those it has to skip.
CREATE VIEW expense_share_coverage AS
SELECT
  s.id AS share_id,
  s.reimbursed_minor -
    (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
     WHERE a.share_id = s.id AND a.reversed_at IS NULL) AS uncovered_minor
FROM expense_shares s;

-- A single reopening may release several allocations together. Reuse them only if no other
-- release happened later or at the same instant, including one with an unknown reason, and the
-- share's amount was not edited since.
CREATE VIEW expense_share_last_reopening AS
SELECT a.share_id, a.expense_id, a.reimbursement_id, a.amount_minor
FROM reimbursement_allocations a
WHERE a.release_reason = 'reopened' AND a.reversed_at IS NOT NULL AND a.reuse_closed_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM reimbursement_allocations other
    WHERE other.share_id = a.share_id
      AND (other.reversed_at > a.reversed_at
        OR (other.reversed_at = a.reversed_at AND other.release_reason IS NOT 'reopened'))
  );

-- Group only this share's releases. Grouping the entire allocation history before filtering
-- by share makes SQLite scan every household for a single review. A transfer can have several
-- applications on this share, so it must still cover their sum. Return null unless all do.
CREATE VIEW expense_share_reusable_payment AS
SELECT s.id AS share_id, (
  SELECT SUM(released.amount_minor)
  FROM (
    SELECT l.reimbursement_id, SUM(l.amount_minor) AS amount_minor
    FROM expense_share_last_reopening l
    WHERE l.share_id = s.id
    GROUP BY l.reimbursement_id
  ) released
  JOIN reimbursement_totals t ON t.reimbursement_id = released.reimbursement_id
  HAVING MIN(t.unapplied_minor - released.amount_minor) >= 0
) AS amount_minor
FROM expense_shares s;

-- Rebuilding the table dropped its triggers. These keep their behavior, and now also require the
-- same two people, a transfer that was not voided, and enough money left in it.
CREATE TRIGGER reimbursement_allocations_same_household
BEFORE INSERT ON reimbursement_allocations
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM reimbursements r
  JOIN expenses e ON e.id = NEW.expense_id AND e.household_id = r.household_id
  JOIN expense_shares s ON s.id = NEW.share_id AND s.expense_id = e.id
    AND s.participant_id = r.debtor_id AND s.paid_to_participant_id = r.creditor_id
  WHERE r.id = NEW.reimbursement_id AND r.voided_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'reimbursement allocations must stay within the household');
END;

CREATE TRIGGER reimbursement_allocations_within_transfer
BEFORE INSERT ON reimbursement_allocations
FOR EACH ROW
WHEN NEW.reversed_at IS NULL AND NEW.amount_minor > (
  SELECT t.unapplied_minor FROM reimbursement_totals t
  WHERE t.reimbursement_id = NEW.reimbursement_id
)
BEGIN
  SELECT RAISE(ABORT, 'reimbursement allocations exceed the transfer');
END;

CREATE TRIGGER reimbursement_allocations_targets_immutable
BEFORE UPDATE OF reimbursement_id, expense_id, share_id, amount_minor, by_mark, reversed_at
ON reimbursement_allocations
FOR EACH ROW
WHEN NEW.reimbursement_id IS NOT OLD.reimbursement_id
  OR NEW.expense_id IS NOT OLD.expense_id
  OR NEW.share_id IS NOT OLD.share_id
  OR NEW.amount_minor IS NOT OLD.amount_minor
  OR NEW.by_mark IS NOT OLD.by_mark
  OR (OLD.reversed_at IS NOT NULL AND NEW.reversed_at IS NOT OLD.reversed_at)
BEGIN
  SELECT RAISE(ABORT, 'reimbursement allocations cannot change their targets');
END;

-- Voiding says the money never moved, so nothing may still rely on it. It cannot be undone.
CREATE TRIGGER reimbursements_void_once
BEFORE UPDATE OF voided_at ON reimbursements
FOR EACH ROW
WHEN NEW.voided_at IS NOT OLD.voided_at AND (
  OLD.voided_at IS NOT NULL
  OR EXISTS (
    SELECT 1 FROM reimbursement_allocations a
    WHERE a.reimbursement_id = OLD.id AND a.reversed_at IS NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'only a transfer without allocations can be voided, once');
END;

-- Payments made before the ledger join it here. Only facts already on a paid share are used: who
-- marked it, when, for how much, and which bulk confirmation it belonged to. Nothing is invented.
-- Money that was reopened or recalculated earlier left no transfer, and paid_on stays null because
-- nobody stated it. Balances, versions, and history do not change. A share with impossible data is
-- skipped instead of failing the upgrade, and remains visible in expense_share_coverage.
--
-- One bulk confirmation is one transfer. Its identifier says how many shares and how much money it
-- covered, so what is left either accounts for all of it or is marked as unverified. Identifiers
-- from before confirmations said so are always unverified.
INSERT INTO reimbursements
  (id, user_id, debtor_id, creditor_id, idempotency_key, request_hash, amount_minor, applied_minor,
   created_at, household_id, source, evidence)
SELECT lower(hex(randomblob(16))), s.marked_by_user_id, s.participant_id, s.paid_to_participant_id,
       ' bulk:' || s.bulk_payment_id, '', SUM(c.uncovered_minor), SUM(c.uncovered_minor),
       MIN(s.paid_at), e.household_id, 'bulk',
       CASE WHEN s.bulk_payment_id LIKE
         'v1.' || COUNT(*) || '.' || SUM(c.uncovered_minor) || '.%'
       THEN 'reconstructed' ELSE 'reconstructed_unverified' END
FROM expense_shares s
JOIN expense_share_coverage c ON c.share_id = s.id AND c.uncovered_minor > 0
JOIN expenses e ON e.id = s.expense_id
WHERE s.status = 'paid' AND s.bulk_payment_id IS NOT NULL
  AND s.participant_id <> s.paid_to_participant_id
GROUP BY s.bulk_payment_id, s.marked_by_user_id, s.participant_id, s.paid_to_participant_id,
         e.household_id
ON CONFLICT (user_id, idempotency_key) DO NOTHING;

-- Older Workers marked a whole batch with the same actor and timestamp. Reopening a share
-- erased its bulk ID, but not this event. A matching foreign share rules out displaying the
-- confirmed sum as pesos. It neither adds to nor invalidates the surviving allocations.
UPDATE reimbursements SET original_currency_uncertain = 1
WHERE evidence = 'reconstructed_unverified'
  AND (household_id, user_id, created_at, debtor_id, creditor_id) IN (
    SELECT e.household_id, h.actor_user_id, h.occurred_at,
           json_extract(h.after_json, '$.participantId'),
           json_extract(h.after_json, '$.paidToParticipantId')
    FROM expenses e JOIN expense_history h ON h.expense_id = e.id
    WHERE e.currency <> 'CLP' AND h.action = 'share_updated'
      AND json_extract(h.after_json, '$.status') = 'paid'
  );

INSERT INTO reimbursement_allocations
  (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, by_mark)
SELECT r.id, s.expense_id, s.id, c.uncovered_minor, 0, 1
FROM expense_shares s
JOIN expense_share_coverage c ON c.share_id = s.id AND c.uncovered_minor > 0
JOIN expenses e ON e.id = s.expense_id
JOIN reimbursements r ON r.user_id = s.marked_by_user_id
  AND r.idempotency_key = ' bulk:' || s.bulk_payment_id
  AND r.evidence <> 'recorded' AND r.household_id = e.household_id
  AND r.debtor_id = s.participant_id AND r.creditor_id = s.paid_to_participant_id
WHERE s.status = 'paid';

-- Every other paid share was marked on its own, or was already paid when its expense was created.
INSERT INTO reimbursements
  (id, user_id, debtor_id, creditor_id, idempotency_key, request_hash, amount_minor, applied_minor,
   created_at, household_id, source, evidence)
SELECT lower(hex(randomblob(16))), s.marked_by_user_id, s.participant_id, s.paid_to_participant_id,
       ' legacy:' || s.id, '', c.uncovered_minor, c.uncovered_minor, s.paid_at, e.household_id,
       CASE WHEN s.paid_at = s.created_at AND s.created_at = e.created_at
       THEN 'initial' ELSE 'mark' END,
       'reconstructed'
FROM expense_shares s
JOIN expense_share_coverage c ON c.share_id = s.id AND c.uncovered_minor > 0
JOIN expenses e ON e.id = s.expense_id
WHERE s.status = 'paid' AND s.bulk_payment_id IS NULL
  AND s.participant_id <> s.paid_to_participant_id;

INSERT INTO reimbursement_allocations
  (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, by_mark)
SELECT r.id, s.expense_id, s.id, c.uncovered_minor, 0, 1
FROM expense_shares s
JOIN expense_share_coverage c ON c.share_id = s.id AND c.uncovered_minor > 0
JOIN reimbursements r ON r.user_id = s.marked_by_user_id AND r.idempotency_key = ' legacy:' || s.id
WHERE s.status = 'paid' AND s.bulk_payment_id IS NULL;

-- The history triggers come after the older payments on purpose: rebuilding a transfer is not
-- something that happened now. Every later application is, including one of a rebuilt transfer.
CREATE TRIGGER history_reimbursement AFTER INSERT ON reimbursement_allocations
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES (NEW.expense_id, (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'reimbursement_recorded',
    NULL,
    json_object('reimbursementId', NEW.reimbursement_id, 'shareId', NEW.share_id, 'amountMinor', NEW.amount_minor, 'remainingMinor', NEW.remaining_minor, 'reversedAt', NEW.reversed_at));
END;

CREATE TRIGGER history_reversal AFTER UPDATE OF reversed_at ON reimbursement_allocations
WHEN OLD.reversed_at IS NOT NEW.reversed_at
BEGIN
  INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
  VALUES (NEW.expense_id, (SELECT user_id FROM expense_history_actor WHERE singleton=1), COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton=1),strftime('%Y-%m-%dT%H:%M:%fZ','now')), 'reimbursement_reversed',
    json_object('reimbursementId', OLD.reimbursement_id, 'shareId', OLD.share_id, 'amountMinor', OLD.amount_minor, 'remainingMinor', OLD.remaining_minor, 'reversedAt', OLD.reversed_at),
    json_object('reimbursementId', NEW.reimbursement_id, 'shareId', NEW.share_id, 'amountMinor', NEW.amount_minor, 'remainingMinor', NEW.remaining_minor, 'reversedAt', NEW.reversed_at, 'releaseReason', NEW.release_reason));
END;

-- The transfers below need an idempotency key like any other. Keys that clients send are trimmed,
-- so the leading space keeps these apart from every key a client could choose.
--
-- Marking a share as paid. Recording an exact amount applies it before the share changes, so
-- nothing is left uncovered here and every statement below does nothing.
CREATE TRIGGER ledger_share_marked_paid AFTER UPDATE OF status ON expense_shares
WHEN NEW.status = 'paid' AND OLD.status <> 'paid'
BEGIN
  -- Marking again what was just marked as pending is the same payment, not a second one. It comes
  -- back only whole, and only while the money it released is still unapplied.
  INSERT INTO reimbursement_allocations
    (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, by_mark, applied_at,
     applied_by_user_id)
  SELECT l.reimbursement_id, l.expense_id, l.share_id, SUM(l.amount_minor), 0, 1, NEW.paid_at,
         NEW.marked_by_user_id
  FROM expense_share_last_reopening l
  WHERE l.share_id = NEW.id AND NEW.bulk_payment_id IS NULL
    AND (SELECT uncovered_minor FROM expense_share_coverage WHERE share_id = NEW.id) =
        (SELECT amount_minor FROM expense_share_reusable_payment WHERE share_id = NEW.id)
  GROUP BY l.share_id, l.expense_id, l.reimbursement_id;
  -- One bulk payment is one transfer. Its shares arrive one by one, and each adds its amount.
  UPDATE reimbursements
  SET amount_minor = amount_minor +
        (SELECT uncovered_minor FROM expense_share_coverage WHERE share_id = NEW.id),
      applied_minor = applied_minor +
        (SELECT uncovered_minor FROM expense_share_coverage WHERE share_id = NEW.id)
  WHERE NEW.bulk_payment_id IS NOT NULL
    AND user_id = NEW.marked_by_user_id AND idempotency_key = ' bulk:' || NEW.bulk_payment_id
    AND (SELECT uncovered_minor FROM expense_share_coverage WHERE share_id = NEW.id) > 0;
  INSERT INTO reimbursements
    (id, user_id, debtor_id, creditor_id, idempotency_key, request_hash, amount_minor,
     applied_minor, created_at, household_id, source)
  SELECT lower(hex(randomblob(16))), NEW.marked_by_user_id, NEW.participant_id,
         NEW.paid_to_participant_id,
         CASE WHEN NEW.bulk_payment_id IS NULL THEN ' mark:' || NEW.id || ':' || e.version
              ELSE ' bulk:' || NEW.bulk_payment_id END,
         '', c.uncovered_minor, c.uncovered_minor, NEW.paid_at, e.household_id,
         CASE WHEN NEW.bulk_payment_id IS NULL THEN 'mark' ELSE 'bulk' END
  FROM expenses e
  JOIN expense_share_coverage c ON c.share_id = NEW.id AND c.uncovered_minor > 0
  WHERE e.id = NEW.expense_id AND NOT EXISTS (
    SELECT 1 FROM reimbursements r
    WHERE NEW.bulk_payment_id IS NOT NULL
      AND r.user_id = NEW.marked_by_user_id AND r.idempotency_key = ' bulk:' || NEW.bulk_payment_id
  );
  INSERT INTO reimbursement_allocations
    (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, by_mark)
  SELECT r.id, NEW.expense_id, NEW.id, c.uncovered_minor, 0, 1
  FROM expenses e
  JOIN expense_share_coverage c ON c.share_id = NEW.id AND c.uncovered_minor > 0
  JOIN reimbursements r ON r.user_id = NEW.marked_by_user_id
    AND r.idempotency_key = CASE
      WHEN NEW.bulk_payment_id IS NULL THEN ' mark:' || NEW.id || ':' || e.version
      ELSE ' bulk:' || NEW.bulk_payment_id END
  WHERE e.id = NEW.expense_id;
END;

-- A new expense can start with shares that were already paid.
CREATE TRIGGER ledger_share_created_paid AFTER INSERT ON expense_shares
WHEN NEW.status = 'paid' AND NEW.share_amount_minor > 0
BEGIN
  INSERT INTO reimbursements
    (id, user_id, debtor_id, creditor_id, idempotency_key, request_hash, amount_minor,
     applied_minor, created_at, household_id, source)
  SELECT lower(hex(randomblob(16))), NEW.marked_by_user_id, NEW.participant_id,
         NEW.paid_to_participant_id, ' initial:' || NEW.id, '', NEW.share_amount_minor,
         NEW.share_amount_minor, NEW.paid_at, e.household_id, 'initial'
  FROM expenses e WHERE e.id = NEW.expense_id;
  INSERT INTO reimbursement_allocations
    (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, by_mark)
  SELECT r.id, NEW.expense_id, NEW.id, NEW.share_amount_minor, 0, 1
  FROM reimbursements r
  WHERE r.user_id = NEW.marked_by_user_id AND r.idempotency_key = ' initial:' || NEW.id;
END;

-- Marking a share as pending releases its money without claiming that it never moved. Transfers
-- that had paid part of the share before the mark stay applied, as partial_paid_minor still says.
CREATE TRIGGER ledger_share_reopened AFTER UPDATE OF status ON expense_shares
WHEN NEW.status = 'pending' AND OLD.status = 'paid'
BEGIN
  -- Earlier Workers reverse exact transfers themselves, in this same transaction.
  UPDATE reimbursement_allocations SET release_reason = 'reopened'
  WHERE share_id = NEW.id AND release_reason IS NULL AND reversed_at = NEW.updated_at;
  UPDATE reimbursement_allocations
  SET reversed_at = NEW.updated_at,
      reversed_by_user_id = (SELECT user_id FROM expense_history_actor WHERE singleton = 1),
      release_reason = 'reopened'
  WHERE share_id = NEW.id AND reversed_at IS NULL AND by_mark = 1 AND counted_as_partial = 0;
END;

-- An open split lets people edit what they owe without replacing the share. What was reopened
-- before the edit paid a different amount, so it stays unapplied until someone applies it.
CREATE TRIGGER ledger_share_amount_edited AFTER UPDATE OF share_amount_minor ON expense_shares
WHEN NEW.share_amount_minor <> OLD.share_amount_minor
BEGIN
  UPDATE reimbursement_allocations SET reuse_closed_at = NEW.updated_at
  WHERE share_id = NEW.id AND release_reason = 'reopened' AND reuse_closed_at IS NULL;
END;

-- Correcting an expense replaces the shares it changes and releases what had paid for them.
CREATE TRIGGER ledger_share_replaced BEFORE DELETE ON expense_shares
BEGIN
  UPDATE reimbursement_allocations SET release_reason = 'expense_edited'
  WHERE share_id = OLD.id AND release_reason IS NULL
    AND reversed_at = (SELECT occurred_at FROM expense_history_actor WHERE singleton = 1);
  UPDATE reimbursement_allocations
  SET reversed_at = COALESCE((SELECT occurred_at FROM expense_history_actor WHERE singleton = 1),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      reversed_by_user_id = (SELECT user_id FROM expense_history_actor WHERE singleton = 1),
      release_reason = 'expense_edited'
  WHERE share_id = OLD.id AND reversed_at IS NULL;
END;

-- Every proof ever attached, including those later replaced or detached. Rows are never removed.
-- expense_share_payment_proofs still holds the one file that each paid share shows today.
CREATE TABLE reimbursement_proofs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Null when the file came with the transfer instead of one of its expenses.
  expense_id TEXT REFERENCES expenses(id),
  -- Not a reference: correcting an expense replaces its shares.
  share_id TEXT,
  -- Null when several transfers paid the share and the file does not say which one it proves.
  reimbursement_id TEXT REFERENCES reimbursements(id),
  object_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  uploaded_by_user_id TEXT NOT NULL REFERENCES app_users(id),
  uploaded_at TEXT NOT NULL,
  CHECK ((expense_id IS NULL) = (share_id IS NULL)),
  CHECK (share_id IS NOT NULL OR reimbursement_id IS NOT NULL)
);

CREATE INDEX idx_reimbursement_proofs_expense ON reimbursement_proofs(expense_id);

CREATE INDEX idx_reimbursement_proofs_transfer ON reimbursement_proofs(reimbursement_id);

CREATE INDEX idx_reimbursement_proofs_object ON reimbursement_proofs(object_key);

-- The transfer a share's proof belongs to: the one that marked it paid, or else its only one.
-- Resolve only this share, including when a trigger attaches many proofs in the same payment.
CREATE VIEW expense_share_proof_transfer AS
SELECT s.id AS share_id, (
  SELECT CASE WHEN MIN(a.reimbursement_id) = MAX(a.reimbursement_id) THEN MIN(a.reimbursement_id) END
  FROM reimbursement_allocations a
  WHERE a.share_id = s.id AND a.reversed_at IS NULL
    AND (a.by_mark = 1 AND a.counted_as_partial = 0) = (
      SELECT MAX(active.by_mark = 1 AND active.counted_as_partial = 0)
      FROM reimbursement_allocations active
      WHERE active.share_id = s.id AND active.reversed_at IS NULL
    )
) AS reimbursement_id
FROM expense_shares s;

INSERT INTO reimbursement_proofs
  (reimbursement_id, object_key, filename, content_type, size_bytes, uploaded_by_user_id,
   uploaded_at)
SELECT id, proof_key, proof_filename, proof_type, proof_size, user_id, created_at
FROM reimbursements
WHERE proof_key IS NOT NULL
ORDER BY created_at, id;

INSERT INTO reimbursement_proofs
  (expense_id, share_id, reimbursement_id, object_key, filename, content_type, size_bytes,
   uploaded_by_user_id, uploaded_at)
SELECT s.expense_id, s.id,
       -- Null for a share that was skipped above.
       CASE WHEN c.uncovered_minor = 0 THEN
         (SELECT t.reimbursement_id FROM expense_share_proof_transfer t WHERE t.share_id = s.id)
       END,
       p.object_key, p.filename, p.content_type, p.size_bytes, p.uploaded_by_user_id, p.uploaded_at
FROM expense_share_payment_proofs p
JOIN expense_shares s ON s.id = p.share_id
JOIN expense_share_coverage c ON c.share_id = s.id
ORDER BY p.uploaded_at, s.id;

CREATE TRIGGER ledger_transfer_proof AFTER INSERT ON reimbursements
WHEN NEW.proof_key IS NOT NULL
BEGIN
  INSERT INTO reimbursement_proofs
    (reimbursement_id, object_key, filename, content_type, size_bytes, uploaded_by_user_id,
     uploaded_at)
  VALUES (NEW.id, NEW.proof_key, NEW.proof_filename, NEW.proof_type, NEW.proof_size, NEW.user_id,
          NEW.created_at);
END;

CREATE TRIGGER ledger_share_proof_attached AFTER INSERT ON expense_share_payment_proofs
WHEN NEW.share_id IS NOT NULL
BEGIN
  INSERT INTO reimbursement_proofs
    (expense_id, share_id, reimbursement_id, object_key, filename, content_type, size_bytes,
     uploaded_by_user_id, uploaded_at)
  SELECT s.expense_id, s.id,
         CASE WHEN c.uncovered_minor = 0 THEN
           (SELECT t.reimbursement_id FROM expense_share_proof_transfer t WHERE t.share_id = s.id)
         END,
         NEW.object_key, NEW.filename, NEW.content_type, NEW.size_bytes, NEW.uploaded_by_user_id,
         NEW.uploaded_at
  FROM expense_shares s JOIN expense_share_coverage c ON c.share_id = s.id
  WHERE s.id = NEW.share_id;
END;

-- Workers before this release delete a proof's file once expense_share_payment_proofs and
-- reimbursements stop naming it. A row without a share keeps the name there, so a file outlives its
-- replacement whichever Worker is running. Nothing shows these rows.
DROP TRIGGER payment_proofs_require_paid_insert;

CREATE TRIGGER payment_proofs_require_paid_insert
BEFORE INSERT ON expense_share_payment_proofs
FOR EACH ROW
WHEN NEW.share_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM expense_shares
  WHERE id = NEW.share_id AND status = 'paid'
)
BEGIN
  SELECT RAISE(ABORT, 'payment proof requires a paid share');
END;

CREATE TRIGGER ledger_share_proof_replaced AFTER UPDATE OF object_key ON expense_share_payment_proofs
WHEN NEW.object_key <> OLD.object_key
BEGIN
  INSERT INTO reimbursement_proofs
    (expense_id, share_id, reimbursement_id, object_key, filename, content_type, size_bytes,
     uploaded_by_user_id, uploaded_at)
  SELECT s.expense_id, s.id,
         CASE WHEN c.uncovered_minor = 0 THEN
           (SELECT t.reimbursement_id FROM expense_share_proof_transfer t WHERE t.share_id = s.id)
         END,
         NEW.object_key, NEW.filename, NEW.content_type, NEW.size_bytes, NEW.uploaded_by_user_id,
         NEW.uploaded_at
  FROM expense_shares s JOIN expense_share_coverage c ON c.share_id = s.id
  WHERE s.id = NEW.share_id;
  INSERT INTO expense_share_payment_proofs
    (share_id, object_key, filename, content_type, size_bytes, uploaded_by_user_id, uploaded_at)
  VALUES (NULL, OLD.object_key, OLD.filename, OLD.content_type, OLD.size_bytes,
          OLD.uploaded_by_user_id, OLD.uploaded_at);
END;

CREATE TRIGGER ledger_share_proof_detached AFTER DELETE ON expense_share_payment_proofs
WHEN OLD.share_id IS NOT NULL
BEGIN
  INSERT INTO expense_share_payment_proofs
    (share_id, object_key, filename, content_type, size_bytes, uploaded_by_user_id, uploaded_at)
  VALUES (NULL, OLD.object_key, OLD.filename, OLD.content_type, OLD.size_bytes,
          OLD.uploaded_by_user_id, OLD.uploaded_at);
END;
