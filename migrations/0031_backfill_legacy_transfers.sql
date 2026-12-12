-- Payments made before the transfer ledger join it. Release 2 of 2: backfill.
--
-- Only facts already on a paid share are used: who marked it, when, for how much, and which bulk
-- confirmation it belonged to. Nothing is invented. Money that was reopened or recalculated before
-- the ledger left no transfer, and paid_on stays null because nobody stated it.
--
-- Every step works on what a share shows as paid but no transfer covers. That makes this safe to
-- repeat and leaves alone every payment the triggers of 0030 already recorded. Balances, versions,
-- and history do not change. A share with impossible data is skipped instead of failing the
-- upgrade, and remains visible in expense_share_coverage. See docs/transfer-ledger.md.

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
  AND s.participant_id <> s.paid_to_participant_id
ON CONFLICT (user_id, idempotency_key) DO NOTHING;

INSERT INTO reimbursement_allocations
  (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, by_mark)
SELECT r.id, s.expense_id, s.id, c.uncovered_minor, 0, 1
FROM expense_shares s
JOIN expense_share_coverage c ON c.share_id = s.id AND c.uncovered_minor > 0
JOIN reimbursements r ON r.user_id = s.marked_by_user_id AND r.idempotency_key = ' legacy:' || s.id
WHERE s.status = 'paid' AND s.bulk_payment_id IS NULL;

-- Proofs attached since the share was marked paid belong to the transfer just rebuilt for it.
UPDATE reimbursement_proofs
SET reimbursement_id = (
  SELECT t.reimbursement_id FROM expense_share_proof_transfer t
  WHERE t.share_id = reimbursement_proofs.share_id
)
WHERE reimbursement_id IS NULL AND EXISTS (
  SELECT 1 FROM expense_shares s
  JOIN expense_share_proof_transfer t ON t.share_id = s.id
  JOIN reimbursements r ON r.id = t.reimbursement_id AND r.evidence <> 'recorded'
  WHERE s.id = reimbursement_proofs.share_id AND reimbursement_proofs.uploaded_at >= s.paid_at
);
