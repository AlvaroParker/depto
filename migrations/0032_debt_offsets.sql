-- Debt offsets: everyone in a closed path of debts agrees to lower each of them by the same amount.
--
-- A owes B, B owes C, C owes A. Lowering all three by the same CLP amount leaves every person's net
-- position unchanged, and nobody transfers money. Each person agrees for themselves to the exact
-- shares, expense versions, balances and membership reviewed. Applying lowers all the shares, or
-- none. Undoing it takes a new agreement from all of them and gives every share back exactly what
-- the offset took.
--
-- An offset is not a payment. It adds no transfer, allocation or proof, and it touches no money that
-- was already sent. expense_share_coverage counts it beside the transfers, so a later mark or exact
-- payment of what is left records only that residual.
--
-- This migration adds tables, views and triggers only. It reads and changes no existing financial
-- data, and a Worker that knows nothing about offsets behaves exactly as before until one is applied.
-- The service writes every statement through expenseActorBatch: the triggers check the acting
-- participant, the times and the household against expense_history_actor.

CREATE TABLE settlements (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE RESTRICT,
  -- 'offset' lowers the debts in its lines. 'reversal' undoes an offset and has no lines of its own.
  kind TEXT NOT NULL CHECK (kind IN ('offset', 'reversal')),
  reverses_id TEXT REFERENCES settlements(id),
  -- A retried proposal finds its row by key. A different request_hash under the same key is a
  -- different proposal, and the service reports a conflict instead of returning this one.
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  request_hash TEXT NOT NULL,
  proposed_by TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  proposed_at TEXT NOT NULL,
  applied_at TEXT,
  applied_by TEXT REFERENCES participants(id) ON DELETE RESTRICT,
  -- Set only by the reversal that everyone agreed to, at the moment it was applied.
  reversed_at TEXT,
  -- A proposal that never applied. 'outdated' means it could no longer apply when someone closed it.
  closed_at TEXT,
  closed_by TEXT REFERENCES participants(id) ON DELETE RESTRICT,
  close_reason TEXT CHECK (close_reason IN ('withdrawn', 'declined', 'outdated')),
  CHECK ((kind = 'reversal') = (reverses_id IS NOT NULL)),
  CHECK ((applied_at IS NULL) = (applied_by IS NULL)),
  CHECK ((closed_at IS NULL) = (closed_by IS NULL) AND (closed_at IS NULL) = (close_reason IS NULL)),
  CHECK (closed_at IS NULL OR applied_at IS NULL),
  CHECK (reversed_at IS NULL OR (kind = 'offset' AND applied_at IS NOT NULL))
);

CREATE UNIQUE INDEX idx_settlements_request
  ON settlements(household_id, proposed_by, idempotency_key);

CREATE INDEX idx_settlements_household ON settlements(household_id, proposed_at);

-- Proposals that can still be agreed to or applied, the only ones settlement_blockers checks.
CREATE INDEX idx_settlements_open ON settlements(household_id, id)
  WHERE applied_at IS NULL AND closed_at IS NULL;

-- An offset has at most one reversal that is open or applied. Closing it allows another proposal.
CREATE UNIQUE INDEX idx_settlements_one_reversal ON settlements(reverses_id)
  WHERE reverses_id IS NOT NULL AND closed_at IS NULL;

-- Everyone whose debts change, and when each one agreed. All of them must, each for themselves.
-- A proposer is one of them, but has agreed only after updating their own row like anyone else.
CREATE TABLE settlement_participants (
  settlement_id TEXT NOT NULL REFERENCES settlements(id),
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  -- participants.joined_at when proposed. Leaving and joining again needs a new proposal.
  joined_at TEXT,
  agreed_at TEXT,
  PRIMARY KEY (settlement_id, participant_id)
);

CREATE INDEX idx_settlement_participants_person ON settlement_participants(participant_id);

-- One closed path, in order: the creditor of each step is the debtor of the next, and the creditor
-- of the last step is the debtor of the first. Every step lowers its share by the same amount.
-- What was reviewed stays here even after the expense changes.
CREATE TABLE settlement_lines (
  settlement_id TEXT NOT NULL REFERENCES settlements(id),
  step INTEGER NOT NULL CHECK (step > 0),
  -- Not a reference, as in reimbursement_proofs. A share cannot be replaced while the offset is in
  -- force, but a closed proposal may name one that a correction replaced later.
  share_id TEXT NOT NULL,
  expense_id TEXT NOT NULL REFERENCES expenses(id),
  expense_version INTEGER NOT NULL,
  expense_name TEXT NOT NULL,
  expense_date TEXT NOT NULL,
  debtor_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  creditor_id TEXT NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  -- What the share still owed when proposed, and how much of it the offset lowers.
  owed_minor INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (
    typeof(amount_minor) = 'integer' AND amount_minor > 0 AND amount_minor <= owed_minor
  ),
  PRIMARY KEY (settlement_id, step),
  UNIQUE (settlement_id, share_id),
  CHECK (debtor_id <> creditor_id)
);

CREATE INDEX idx_settlement_lines_share ON settlement_lines(share_id);

CREATE INDEX idx_settlement_lines_expense ON settlement_lines(expense_id);

-- How much of each share the offsets in force have lowered, only for shares that have one. As in
-- 0030, look up one share before summing: a grouped view is not narrowed to the share when another
-- view or trigger correlates it, and would scan every household's lines on each payment.
CREATE VIEW expense_share_settlements AS
SELECT t.share_id, t.settled_minor FROM (
  SELECT s.id AS share_id, (
    SELECT SUM(l.amount_minor) FROM settlement_lines l
    JOIN settlements a ON a.id = l.settlement_id
    WHERE l.share_id = s.id AND a.kind = 'offset'
      AND a.applied_at IS NOT NULL AND a.reversed_at IS NULL
  ) AS settled_minor
  FROM expense_shares s
) t WHERE t.settled_minor IS NOT NULL;

-- The 0030 view, now aware of offsets: what a share shows as paid, minus the transfers and the
-- offsets that back it. Zero for every share that never used an offset is exactly as before.
DROP VIEW expense_share_coverage;

CREATE VIEW expense_share_coverage AS
SELECT
  s.id AS share_id,
  s.reimbursed_minor -
    (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
     WHERE a.share_id = s.id AND a.reversed_at IS NULL) -
    COALESCE((SELECT x.settled_minor FROM expense_share_settlements x WHERE x.share_id = s.id), 0)
    AS uncovered_minor
FROM expense_shares s;

-- Why an open proposal cannot be agreed to or applied right now. Nothing here changes data: the
-- service shows these reasons, and the agreement and apply triggers refuse while any exists.
--   expense_changed       the share, its expense or its balance is not what was reviewed
--   uncovered_payment     what the share shows as paid is not exactly backed by transfers and offsets
--   inconsistent_parties  a transfer applied to the share names other people or another household
--   member_inactive       a participant left, was disabled, joined again, or the household closed
--   incomplete_terms      the path is not closed, or the participants are not exactly its people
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
  JOIN households h ON h.id = m.household_id AND h.archived_at IS NULL
  JOIN app_users u ON u.id = m.user_id AND u.disabled_at IS NULL
  WHERE m.id = p.participant_id AND m.household_id = a.household_id AND m.active = 1
    AND m.joined_at IS p.joined_at
)
UNION ALL
SELECT a.household_id, a.id, 'incomplete_terms', NULL, NULL
FROM settlements a
WHERE a.applied_at IS NULL AND a.closed_at IS NULL AND (
  (a.kind = 'offset' AND (
    (SELECT COUNT(*) FROM settlement_lines l WHERE l.settlement_id = a.id) < 2
    OR (SELECT l.creditor_id FROM settlement_lines l WHERE l.settlement_id = a.id
        ORDER BY l.step DESC LIMIT 1)
      IS NOT (SELECT l.debtor_id FROM settlement_lines l WHERE l.settlement_id = a.id AND l.step = 1)
    OR EXISTS (
      SELECT debtor_id FROM settlement_lines WHERE settlement_id = a.id
      EXCEPT SELECT participant_id FROM settlement_participants WHERE settlement_id = a.id
    )
    OR EXISTS (
      SELECT participant_id FROM settlement_participants WHERE settlement_id = a.id
      EXCEPT SELECT debtor_id FROM settlement_lines WHERE settlement_id = a.id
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

-- A proposal starts open, by the acting participant, in their household. A reversal names an offset
-- in force in the same household, proposed by one of its participants.
CREATE TRIGGER settlements_insert_guard BEFORE INSERT ON settlements
WHEN NEW.applied_at IS NOT NULL OR NEW.applied_by IS NOT NULL OR NEW.reversed_at IS NOT NULL
  OR NEW.closed_at IS NOT NULL OR NEW.closed_by IS NOT NULL OR NEW.close_reason IS NOT NULL
  OR NEW.proposed_by IS NOT (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
  OR NEW.proposed_at IS NOT (SELECT occurred_at FROM expense_history_actor WHERE singleton = 1)
  OR NOT EXISTS (
    SELECT 1 FROM participants m WHERE m.id = NEW.proposed_by AND m.household_id = NEW.household_id
  )
  OR (NEW.kind = 'reversal' AND NOT EXISTS (
    SELECT 1 FROM settlements original
    JOIN settlement_participants p ON p.settlement_id = original.id
      AND p.participant_id = NEW.proposed_by
    WHERE original.id = NEW.reverses_id AND original.household_id = NEW.household_id
      AND original.kind = 'offset' AND original.applied_at IS NOT NULL
      AND original.reversed_at IS NULL
  ))
BEGIN
  SELECT RAISE(ABORT, 'settlement_invalid');
END;

-- Participants join only before anyone agrees, as active members of the household with the
-- membership they hold now. A reversal can only include participants of its offset.
CREATE TRIGGER settlement_participants_insert_guard BEFORE INSERT ON settlement_participants
WHEN NEW.agreed_at IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM settlements a
    JOIN participants m ON m.id = NEW.participant_id AND m.household_id = a.household_id
    JOIN households h ON h.id = m.household_id AND h.archived_at IS NULL
    JOIN app_users u ON u.id = m.user_id AND u.disabled_at IS NULL
    WHERE a.id = NEW.settlement_id AND a.applied_at IS NULL AND a.closed_at IS NULL
      AND m.active = 1 AND m.joined_at IS NEW.joined_at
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

-- Lines are added in order before anyone agrees, and each continues the path with the same amount
-- and a debtor not yet in it. What a line says about its share must be true when it is added.
-- Whether the path closes is checked when someone agrees and when it applies.
CREATE TRIGGER settlement_lines_insert_guard BEFORE INSERT ON settlement_lines
WHEN NOT EXISTS (
    SELECT 1 FROM settlements a
    WHERE a.id = NEW.settlement_id AND a.kind = 'offset'
      AND a.applied_at IS NULL AND a.closed_at IS NULL
  )
  OR EXISTS (
    SELECT 1 FROM settlement_participants p
    WHERE p.settlement_id = NEW.settlement_id AND p.agreed_at IS NOT NULL
  )
  OR NEW.step <> 1 + (SELECT COUNT(*) FROM settlement_lines l WHERE l.settlement_id = NEW.settlement_id)
  OR (NEW.step > 1 AND NEW.debtor_id IS NOT (
    SELECT l.creditor_id FROM settlement_lines l
    WHERE l.settlement_id = NEW.settlement_id AND l.step = NEW.step - 1
  ))
  OR (NEW.step > 1 AND NEW.amount_minor IS NOT (
    SELECT l.amount_minor FROM settlement_lines l
    WHERE l.settlement_id = NEW.settlement_id AND l.step = 1
  ))
  OR EXISTS (
    SELECT 1 FROM settlement_lines l
    WHERE l.settlement_id = NEW.settlement_id AND l.debtor_id = NEW.debtor_id
  )
BEGIN
  SELECT RAISE(ABORT, 'settlement_invalid');
END;

CREATE TRIGGER settlement_lines_insert_current BEFORE INSERT ON settlement_lines
WHEN NOT EXISTS (
    SELECT 1 FROM settlements a
    JOIN expenses e ON e.id = NEW.expense_id AND e.household_id = a.household_id
    JOIN expense_shares s ON s.id = NEW.share_id AND s.expense_id = e.id
    WHERE a.id = NEW.settlement_id AND e.deleted_at IS NULL AND e.currency = 'CLP'
      AND e.version = NEW.expense_version AND e.name = NEW.expense_name
      AND e.expense_date = NEW.expense_date AND e.paid_by_participant_id = NEW.creditor_id
      AND s.participant_id = NEW.debtor_id AND s.paid_to_participant_id = NEW.creditor_id
      AND s.status = 'pending' AND s.remaining_minor = NEW.owed_minor
  )
BEGIN
  SELECT RAISE(ABORT, 'settlement_changed');
END;

CREATE TRIGGER settlements_terms_immutable
BEFORE UPDATE OF id, household_id, kind, reverses_id, idempotency_key, request_hash, proposed_by,
  proposed_at ON settlements
BEGIN
  SELECT RAISE(ABORT, 'settlement terms cannot change');
END;

CREATE TRIGGER settlements_no_delete BEFORE DELETE ON settlements
BEGIN
  SELECT RAISE(ABORT, 'settlement terms cannot change');
END;

CREATE TRIGGER settlement_lines_no_update BEFORE UPDATE ON settlement_lines
BEGIN
  SELECT RAISE(ABORT, 'settlement terms cannot change');
END;

CREATE TRIGGER settlement_lines_no_delete BEFORE DELETE ON settlement_lines
BEGIN
  SELECT RAISE(ABORT, 'settlement terms cannot change');
END;

CREATE TRIGGER settlement_participants_no_delete BEFORE DELETE ON settlement_participants
BEGIN
  SELECT RAISE(ABORT, 'settlement terms cannot change');
END;

CREATE TRIGGER settlement_participants_immutable
BEFORE UPDATE OF settlement_id, participant_id, joined_at ON settlement_participants
BEGIN
  SELECT RAISE(ABORT, 'settlement terms cannot change');
END;

-- Each person agrees once, only for themselves, now, and only to a proposal that could apply.
CREATE TRIGGER settlement_agreement_guard BEFORE UPDATE OF agreed_at ON settlement_participants
WHEN OLD.agreed_at IS NOT NULL OR NEW.agreed_at IS NULL
  OR NEW.participant_id IS NOT (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
  OR NEW.agreed_at IS NOT (SELECT occurred_at FROM expense_history_actor WHERE singleton = 1)
  OR NOT EXISTS (
    SELECT 1 FROM settlements a
    WHERE a.id = NEW.settlement_id AND a.applied_at IS NULL AND a.closed_at IS NULL
  )
  OR EXISTS (SELECT 1 FROM settlement_blockers b WHERE b.settlement_id = NEW.settlement_id)
BEGIN
  SELECT RAISE(ABORT, 'settlement_changed');
END;

-- Only a participant closes a proposal that never applied. The proposer withdraws it, someone who
-- has not agreed declines it, and anyone may close it as outdated once it can no longer apply.
CREATE TRIGGER settlements_close_guard
BEFORE UPDATE OF closed_at, closed_by, close_reason ON settlements
WHEN OLD.closed_at IS NOT NULL OR OLD.applied_at IS NOT NULL OR NEW.closed_at IS NULL
  OR NEW.closed_by IS NOT (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
  OR NEW.closed_at IS NOT (SELECT occurred_at FROM expense_history_actor WHERE singleton = 1)
  OR NOT EXISTS (
    SELECT 1 FROM settlement_participants p
    WHERE p.settlement_id = OLD.id AND p.participant_id = NEW.closed_by
      AND (NEW.close_reason <> 'declined' OR p.agreed_at IS NULL)
  )
  OR (NEW.close_reason = 'withdrawn' AND NEW.closed_by IS NOT OLD.proposed_by)
  OR (NEW.close_reason = 'outdated'
    AND NOT EXISTS (SELECT 1 FROM settlement_blockers b WHERE b.settlement_id = OLD.id))
BEGIN
  SELECT RAISE(ABORT, 'settlement_invalid');
END;

-- Applying needs an open proposal, every agreement, no blocker, and one of its participants acting
-- now. A second application, or one after closing, is refused.
CREATE TRIGGER settlements_apply_guard BEFORE UPDATE OF applied_at, applied_by ON settlements
WHEN OLD.applied_at IS NOT NULL OR OLD.closed_at IS NOT NULL OR NEW.applied_at IS NULL
  OR NEW.applied_by IS NOT (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
  OR NEW.applied_at IS NOT (SELECT occurred_at FROM expense_history_actor WHERE singleton = 1)
  OR NOT EXISTS (
    SELECT 1 FROM settlement_participants p
    WHERE p.settlement_id = OLD.id AND p.participant_id = NEW.applied_by
  )
  OR EXISTS (
    SELECT 1 FROM settlement_participants p WHERE p.settlement_id = OLD.id AND p.agreed_at IS NULL
  )
  OR EXISTS (SELECT 1 FROM settlement_blockers b WHERE b.settlement_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'settlement_changed');
END;

-- Applying an offset is what lowers its shares, all of them in this statement. A share it pays in
-- full becomes paid like an exact transfer would, with partial_paid_minor at the whole share, so
-- ledger_share_marked_paid finds nothing uncovered and adds no transfer. Each share_updated event is
-- tagged with the offset, and a settlement_applied event names that exact event.
CREATE TRIGGER settlements_apply AFTER UPDATE OF applied_at ON settlements
WHEN NEW.applied_at IS NOT NULL AND OLD.applied_at IS NULL AND NEW.kind = 'offset'
BEGIN
  UPDATE expense_shares
  SET partial_paid_minor = partial_paid_minor + (
        SELECT l.amount_minor FROM settlement_lines l
        WHERE l.settlement_id = NEW.id AND l.share_id = expense_shares.id
      ),
      status = CASE WHEN remaining_minor = (
        SELECT l.amount_minor FROM settlement_lines l
        WHERE l.settlement_id = NEW.id AND l.share_id = expense_shares.id
      ) THEN 'paid' ELSE status END,
      paid_at = CASE WHEN remaining_minor = (
        SELECT l.amount_minor FROM settlement_lines l
        WHERE l.settlement_id = NEW.id AND l.share_id = expense_shares.id
      ) THEN NEW.applied_at ELSE paid_at END,
      marked_by_user_id = CASE WHEN remaining_minor = (
        SELECT l.amount_minor FROM settlement_lines l
        WHERE l.settlement_id = NEW.id AND l.share_id = expense_shares.id
      ) THEN (SELECT user_id FROM expense_history_actor WHERE singleton = 1)
        ELSE marked_by_user_id END,
      bulk_payment_id = NULL, bulk_paid_minor = NULL, updated_at = NEW.applied_at
  WHERE id IN (SELECT share_id FROM settlement_lines WHERE settlement_id = NEW.id);
  INSERT INTO expense_history (expense_id, actor_user_id, occurred_at, action, after_json)
  SELECT l.expense_id, (SELECT user_id FROM expense_history_actor WHERE singleton = 1),
         NEW.applied_at, 'settlement_applied',
         json_object('settlementId', NEW.id, 'step', l.step, 'shareId', l.share_id,
           'debtorId', l.debtor_id, 'creditorId', l.creditor_id, 'owedMinor', l.owed_minor,
           'amountMinor', l.amount_minor, 'shareEventId', (
             SELECT MAX(h.id) FROM expense_history h
             WHERE h.expense_id = l.expense_id AND h.action = 'share_updated'
               AND json_extract(h.after_json, '$.shareId') = l.share_id
           ))
  FROM settlement_lines l WHERE l.settlement_id = NEW.id ORDER BY l.step;
  UPDATE expense_history SET after_json = json_set(after_json, '$.settlementId', NEW.id)
  WHERE action = 'share_updated' AND id IN (
    SELECT json_extract(h.after_json, '$.shareEventId') FROM expense_history h
    JOIN settlement_lines l ON l.settlement_id = NEW.id AND h.expense_id = l.expense_id
    WHERE h.action = 'settlement_applied' AND json_extract(h.after_json, '$.settlementId') = NEW.id
  );
END;

CREATE TRIGGER settlements_apply_reversal AFTER UPDATE OF applied_at ON settlements
WHEN NEW.applied_at IS NOT NULL AND OLD.applied_at IS NULL AND NEW.kind = 'reversal'
BEGIN
  UPDATE settlements SET reversed_at = NEW.applied_at WHERE id = NEW.reverses_id;
END;

CREATE TRIGGER settlements_reverse_guard BEFORE UPDATE OF reversed_at ON settlements
WHEN OLD.reversed_at IS NOT NULL OR NEW.reversed_at IS NULL OR NOT EXISTS (
  SELECT 1 FROM settlements reversal
  WHERE reversal.reverses_id = OLD.id AND reversal.applied_at = NEW.reversed_at
)
BEGIN
  SELECT RAISE(ABORT, 'settlement_invalid');
END;

-- Undoing gives every share back exactly what the offset took. Payments made since then stay
-- applied: a mark that completed the share now counts as a partial payment, so reopening releases
-- nothing. A paid share has to lose its proof before it is pending again. The file stays in
-- reimbursement_proofs and in the private object store, as for any reopening.
CREATE TRIGGER settlements_reverse AFTER UPDATE OF reversed_at ON settlements
WHEN NEW.reversed_at IS NOT NULL AND OLD.reversed_at IS NULL
BEGIN
  UPDATE reimbursement_allocations SET counted_as_partial = 1
  WHERE reversed_at IS NULL AND by_mark = 1 AND counted_as_partial = 0
    AND share_id IN (SELECT share_id FROM settlement_lines WHERE settlement_id = NEW.id);
  DELETE FROM expense_share_payment_proofs
  WHERE share_id IN (SELECT share_id FROM settlement_lines WHERE settlement_id = NEW.id);
  UPDATE expense_shares
  SET partial_paid_minor = reimbursed_minor - (
        SELECT l.amount_minor FROM settlement_lines l
        WHERE l.settlement_id = NEW.id AND l.share_id = expense_shares.id
      ),
      status = 'pending', paid_at = NULL, marked_by_user_id = NULL, bulk_payment_id = NULL,
      bulk_paid_minor = NULL, updated_at = NEW.reversed_at
  WHERE id IN (SELECT share_id FROM settlement_lines WHERE settlement_id = NEW.id);
  INSERT INTO expense_history (expense_id, actor_user_id, occurred_at, action, after_json)
  SELECT l.expense_id, (SELECT user_id FROM expense_history_actor WHERE singleton = 1),
         NEW.reversed_at, 'settlement_reversed',
         json_object('settlementId', NEW.id, 'reversalId', (
             SELECT r.id FROM settlements r
             WHERE r.reverses_id = NEW.id AND r.applied_at = NEW.reversed_at
           ), 'step', l.step, 'shareId', l.share_id, 'debtorId', l.debtor_id,
           'creditorId', l.creditor_id, 'amountMinor', l.amount_minor, 'shareEventId', (
             SELECT MAX(h.id) FROM expense_history h
             WHERE h.expense_id = l.expense_id AND h.action = 'share_updated'
               AND json_extract(h.after_json, '$.shareId') = l.share_id
           ))
  FROM settlement_lines l WHERE l.settlement_id = NEW.id ORDER BY l.step;
  UPDATE expense_history SET after_json = json_set(after_json, '$.settlementId', NEW.id,
    '$.reversed', json('true'))
  WHERE action = 'share_updated' AND id IN (
    SELECT json_extract(h.after_json, '$.shareEventId') FROM expense_history h
    JOIN settlement_lines l ON l.settlement_id = NEW.id AND h.expense_id = l.expense_id
    WHERE h.action = 'settlement_reversed' AND json_extract(h.after_json, '$.settlementId') = NEW.id
  );
END;

-- While an offset is in force its shares keep their people, their amount and at least what it
-- lowered, and their expenses stay live, in CLP, with the same payer. This refuses, from any Worker,
-- corrections that replace or change those shares, deleting the expense, and reopenings, releases or
-- voids that would drop the offset from what the share shows as paid. Reopening a mark that paid the
-- rest is still allowed, as is paying the rest. Undoing the offset first allows everything else.
CREATE TRIGGER settled_share_keeps_offset BEFORE UPDATE ON expense_shares
WHEN EXISTS (SELECT 1 FROM expense_share_settlements x WHERE x.share_id = OLD.id)
  AND (NEW.id IS NOT OLD.id OR NEW.expense_id IS NOT OLD.expense_id
    OR NEW.participant_id IS NOT OLD.participant_id
    OR NEW.paid_to_participant_id IS NOT OLD.paid_to_participant_id
    OR NEW.share_amount_minor IS NOT OLD.share_amount_minor
    OR CASE WHEN NEW.status = 'paid' THEN NEW.share_amount_minor ELSE NEW.partial_paid_minor END
      < (SELECT x.settled_minor FROM expense_share_settlements x WHERE x.share_id = OLD.id))
BEGIN
  SELECT RAISE(ABORT, 'settlement_linked');
END;

CREATE TRIGGER settled_share_no_delete BEFORE DELETE ON expense_shares
WHEN EXISTS (SELECT 1 FROM expense_share_settlements x WHERE x.share_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'settlement_linked');
END;

CREATE TRIGGER settled_expense_keeps_offset
BEFORE UPDATE OF deleted_at, currency, paid_by_participant_id, household_id, expense_date, amount_minor, split_mode ON expenses
WHEN ((OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
    OR NEW.currency IS NOT OLD.currency
    OR NEW.expense_date IS NOT OLD.expense_date
    OR NEW.amount_minor IS NOT OLD.amount_minor
    OR NEW.split_mode IS NOT OLD.split_mode
    OR NEW.paid_by_participant_id IS NOT OLD.paid_by_participant_id
    OR NEW.household_id IS NOT OLD.household_id)
  AND EXISTS (
    SELECT 1 FROM settlement_lines l
    JOIN settlements a ON a.id = l.settlement_id
    WHERE l.expense_id = OLD.id AND a.kind = 'offset'
      AND a.applied_at IS NOT NULL AND a.reversed_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'settlement_linked');
END;
