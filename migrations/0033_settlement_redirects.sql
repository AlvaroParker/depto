-- In A -> B -> C, everyone agrees to the same reduction of both debts. A alone can then
-- confirm one real transfer to C. The lines, their coverage, history and reversal use 0032.
-- No allocation pretends A paid B or B paid C. Existing agreements and payments stay untouched.
CREATE TABLE settlement_redirects (
  settlement_id TEXT NOT NULL PRIMARY KEY REFERENCES settlements(id),
  payer_id TEXT NOT NULL REFERENCES participants(id),
  recipient_id TEXT NOT NULL REFERENCES participants(id),
  approved_at TEXT,
  reimbursement_id TEXT REFERENCES reimbursements(id),
  resolved_at TEXT,
  -- 'unapplied' records money sent before the terms went stale. 'recorded' acknowledges
  -- a payment already in the ledger. Neither consumes that money or changes any share.
  resolution TEXT CHECK (resolution IN ('applied', 'unapplied', 'recorded', 'not_sent')),
  CHECK (payer_id <> recipient_id),
  CHECK ((resolution IS NULL) = (resolved_at IS NULL)),
  CHECK (resolved_at IS NULL OR approved_at IS NOT NULL),
  CHECK ((reimbursement_id IS NOT NULL) = (resolution IS NOT NULL AND resolution <> 'not_sent'))
);

CREATE INDEX idx_redirects_reimbursement ON settlement_redirects(reimbursement_id)
  WHERE reimbursement_id IS NOT NULL;

CREATE INDEX idx_redirects_pending ON settlement_redirects(payer_id, recipient_id)
  WHERE approved_at IS NOT NULL AND resolved_at IS NULL;

-- Until the payer reviews what actually happened, either recipient could be paid twice.
-- This remains true if the proposed debts have changed in the meantime.
CREATE VIEW pending_redirects AS
SELECT d.settlement_id, s.household_id, d.payer_id, d.recipient_id, l.creditor_id
FROM settlement_redirects d
JOIN settlements s ON s.id = d.settlement_id
JOIN settlement_lines l ON l.settlement_id = d.settlement_id AND l.step = 1
WHERE d.approved_at IS NOT NULL AND d.resolved_at IS NULL;

-- All routes to a new transfer, including marks and bulk payments, insert here.
-- Only the internal key for an actual pending payment can pass. The key starts with a
-- space, outside the trimmed keys accepted from clients.
CREATE TRIGGER redirect_review_before_payment BEFORE INSERT ON reimbursements
WHEN EXISTS (
  SELECT 1 FROM pending_redirects p
  WHERE p.household_id = NEW.household_id AND p.payer_id = NEW.debtor_id
    AND NEW.creditor_id IN (p.recipient_id, p.creditor_id)
) AND NOT EXISTS (
  SELECT 1 FROM pending_redirects p
  JOIN settlement_lines l ON l.settlement_id = p.settlement_id AND l.step = 1
  JOIN expense_history_actor a ON a.singleton = 1 AND a.participant_id = p.payer_id
  WHERE p.household_id = NEW.household_id AND p.payer_id = NEW.debtor_id
    AND p.recipient_id = NEW.creditor_id AND NEW.user_id = a.user_id
    AND NEW.idempotency_key = ' redirect:' || p.settlement_id
    AND NEW.source = 'exact' AND NEW.amount_minor = l.amount_minor
    AND date(NEW.paid_on, '+0 days') = NEW.paid_on
)
BEGIN
  SELECT RAISE(ABORT, 'redirect_review_required');
END;

-- 0032 already checks the order, distinct debtors, equal amounts and snapshot of each line.
-- Fix the endpoints after the last line and before the first acceptance. A final creditor
-- who was also a debtor would repeat a person or close the path.
CREATE TRIGGER redirect_insert_guard BEFORE INSERT ON settlement_redirects
WHEN NEW.approved_at IS NOT NULL OR NEW.resolution IS NOT NULL
  OR NEW.payer_id IS NOT (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
  OR NOT EXISTS (
    SELECT 1 FROM settlements a
    JOIN settlement_lines first ON first.settlement_id = a.id AND first.step = 1
    JOIN settlement_lines last ON last.settlement_id = a.id
      AND last.step = (SELECT MAX(step) FROM settlement_lines WHERE settlement_id = a.id)
    WHERE a.id = NEW.settlement_id AND a.kind = 'offset' AND a.proposed_by = NEW.payer_id
      AND a.closed_at IS NULL AND a.applied_at IS NULL AND last.step >= 2
      AND first.debtor_id = NEW.payer_id AND last.creditor_id = NEW.recipient_id
      AND typeof(first.amount_minor) = 'integer'
  )
  OR EXISTS (
    SELECT 1 FROM settlement_lines WHERE settlement_id = NEW.settlement_id AND debtor_id = NEW.recipient_id
  )
  OR EXISTS (
    SELECT 1 FROM settlement_participants WHERE settlement_id = NEW.settlement_id AND agreed_at IS NOT NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'settlement_invalid');
END;

CREATE TRIGGER redirect_lines_complete BEFORE INSERT ON settlement_lines
WHEN EXISTS (SELECT 1 FROM settlement_redirects WHERE settlement_id = NEW.settlement_id)
BEGIN
  SELECT RAISE(ABORT, 'settlement_invalid');
END;

CREATE TRIGGER redirect_terms_immutable
BEFORE UPDATE OF settlement_id, payer_id, recipient_id ON settlement_redirects
BEGIN
  SELECT RAISE(ABORT, 'settlement_invalid');
END;

CREATE TRIGGER redirect_no_delete BEFORE DELETE ON settlement_redirects
BEGIN
  SELECT RAISE(ABORT, 'settlement_invalid');
END;

-- Retain 0032's freshness and reversal checks. Only the path rule changes. A cycle needs
-- exactly its debtors. An open chain also needs the final recipient to sign.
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
  JOIN households h ON h.id = m.household_id AND h.archived_at IS NULL
  JOIN app_users u ON u.id = m.user_id AND u.disabled_at IS NULL
  WHERE m.id = p.participant_id AND m.household_id = a.household_id AND m.active = 1
    AND m.joined_at IS p.joined_at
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

-- Last consent enables the payer's review. No debt changes until the payer confirms.
CREATE TRIGGER redirect_approved AFTER UPDATE OF agreed_at ON settlement_participants
WHEN NOT EXISTS (
  SELECT 1 FROM settlement_participants WHERE settlement_id = NEW.settlement_id AND agreed_at IS NULL
)
BEGIN
  UPDATE settlement_redirects SET approved_at = NEW.agreed_at WHERE settlement_id = NEW.settlement_id;
END;

CREATE TRIGGER redirect_approval_guard BEFORE UPDATE OF approved_at ON settlement_redirects
WHEN OLD.approved_at IS NOT NULL OR NEW.approved_at IS NULL
  OR NEW.approved_at IS NOT (SELECT occurred_at FROM expense_history_actor WHERE singleton = 1)
  OR NOT EXISTS (
    SELECT 1 FROM settlement_participants WHERE settlement_id = OLD.settlement_id AND agreed_at = NEW.approved_at
  )
  OR EXISTS (
    SELECT 1 FROM settlement_participants WHERE settlement_id = OLD.settlement_id AND agreed_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'settlement_invalid');
END;

-- A generic application (including the previous Worker's last-signature write) cannot
-- lower a chain without the payer's receipt. A generic close cannot hide a pending review.
CREATE TRIGGER redirect_apply_guard BEFORE UPDATE OF applied_at ON settlements
WHEN EXISTS (
  SELECT 1 FROM settlement_redirects d WHERE d.settlement_id = OLD.id
    AND (d.resolution IS NOT 'applied' OR d.payer_id IS NOT NEW.applied_by
      OR d.resolved_at IS NOT NEW.applied_at)
)
BEGIN
  SELECT RAISE(ABORT, 'settlement_changed');
END;

CREATE TRIGGER redirect_close_guard BEFORE UPDATE OF closed_at ON settlements
WHEN EXISTS (
  SELECT 1 FROM settlement_redirects d WHERE d.settlement_id = OLD.id
    AND d.approved_at IS NOT NULL AND d.resolution IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'settlement_changed');
END;

-- The payer resolves an approved chain once. Even when the other people or shares have
-- changed, the payer can account for money already sent without applying the adjustment.
-- Funding uses one whole, dated transfer recorded for this agreement. No historical allocation
-- (even a released one) or earlier redirect can supply it. An acknowledgement consumes no money.
CREATE TRIGGER redirect_resolution_guard
BEFORE UPDATE OF reimbursement_id, resolved_at, resolution ON settlement_redirects
WHEN OLD.approved_at IS NULL OR OLD.resolved_at IS NOT NULL OR NEW.resolved_at IS NULL
  OR NEW.resolved_at IS NOT (SELECT occurred_at FROM expense_history_actor WHERE singleton = 1)
  OR OLD.payer_id IS NOT (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
  OR (NEW.resolution = 'unapplied'
    AND NOT EXISTS (SELECT 1 FROM settlements WHERE id = OLD.settlement_id AND closed_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM settlement_blockers WHERE settlement_id = OLD.settlement_id))
  OR (NEW.resolution <> 'not_sent' AND NOT EXISTS (
    SELECT 1 FROM reimbursements r
    JOIN settlements s ON s.id = OLD.settlement_id AND s.household_id = r.household_id
    JOIN settlement_lines l ON l.settlement_id = s.id AND l.step = 1
    WHERE r.id = NEW.reimbursement_id AND r.debtor_id = OLD.payer_id AND r.creditor_id = OLD.recipient_id
      AND r.user_id = (SELECT user_id FROM expense_history_actor WHERE singleton = 1)
      AND r.amount_minor = l.amount_minor AND r.voided_at IS NULL
      AND r.source = 'exact' AND r.evidence = 'recorded' AND r.original_currency_uncertain = 0
      AND (NEW.resolution = 'recorded' OR (
        r.idempotency_key = ' redirect:' || OLD.settlement_id
        AND date(r.paid_on, '+0 days') = r.paid_on
        AND NOT EXISTS (SELECT 1 FROM reimbursement_allocations WHERE reimbursement_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM settlement_redirects WHERE reimbursement_id = r.id)
      ))
  ))
BEGIN
  SELECT RAISE(ABORT, 'settlement_changed');
END;

-- Apply in this very statement, through all the original guards (including fresh consent
-- and unchanged balances). Failure rolls back the resolution and the whole actor batch.
CREATE TRIGGER redirect_resolved AFTER UPDATE OF resolution ON settlement_redirects
BEGIN
  UPDATE settlements SET applied_at = NEW.resolved_at, applied_by = NEW.payer_id
  WHERE id = NEW.settlement_id AND NEW.resolution = 'applied';
  UPDATE settlements SET closed_at = NEW.resolved_at, closed_by = NEW.payer_id,
    close_reason = CASE WHEN EXISTS (
      SELECT 1 FROM settlement_blockers WHERE settlement_id = NEW.settlement_id
    ) THEN 'outdated' ELSE 'withdrawn' END
  WHERE id = NEW.settlement_id AND NEW.resolution <> 'applied' AND closed_at IS NULL;
END;

-- Undoing the agreement restores just the original debts. The payment remains in the ledger,
-- then available once for ordinary correction. While active it cannot be voided or edited.
CREATE TRIGGER redirected_payment_in_use BEFORE UPDATE ON reimbursements
WHEN EXISTS (
  SELECT 1 FROM settlement_redirects d JOIN settlements s ON s.id = d.settlement_id
  WHERE d.reimbursement_id = OLD.id AND d.resolution = 'applied' AND s.reversed_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'settlement_linked');
END;

-- Keep 0031's ordinary applied, held, and retired money exactly as before. The allocation
-- limit trigger already consults unapplied_minor, so the same pesos cannot be spent twice.
DROP VIEW reimbursement_totals;

CREATE VIEW reimbursement_totals AS
SELECT
  r.id AS reimbursement_id,
  CASE WHEN s.id IS NOT NULL THEN r.amount_minor ELSE
    (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
     JOIN expenses e ON e.id = a.expense_id
     WHERE a.reimbursement_id = r.id AND a.reversed_at IS NULL AND e.deleted_at IS NULL)
  END AS applied_minor,
  (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
   JOIN expenses e ON e.id = a.expense_id
   WHERE a.reimbursement_id = r.id AND a.reversed_at IS NULL AND e.deleted_at IS NOT NULL)
    AS held_minor,
  CASE WHEN r.voided_at IS NOT NULL OR s.id IS NOT NULL THEN 0 ELSE r.amount_minor -
    (SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
     LEFT JOIN payment_decisions p ON p.allocation_id = a.id
     WHERE a.reimbursement_id = r.id AND (a.reversed_at IS NULL OR p.decision IN ('cancel','archive')))
  END AS unapplied_minor,
  CASE WHEN s.id IS NOT NULL THEN r.amount_minor ELSE 0 END AS settled_minor
FROM reimbursements r
LEFT JOIN settlement_redirects d ON d.reimbursement_id = r.id AND d.resolution = 'applied'
LEFT JOIN settlements s ON s.id = d.settlement_id AND s.applied_at IS NOT NULL AND s.reversed_at IS NULL;
