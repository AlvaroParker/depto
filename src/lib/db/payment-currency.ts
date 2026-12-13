/** A review includes both directions, even without netting. Pass SQL expressions, never user input. */
export function hasForeignDebtSql(household: string, debtor: string, creditor: string) {
	return `EXISTS (
	SELECT 1 FROM expense_shares s JOIN expenses e ON e.id = s.expense_id
	WHERE e.household_id = ${household} AND e.deleted_at IS NULL AND e.currency <> 'CLP'
	  AND s.remaining_minor > 0
	  AND ((s.participant_id = ${debtor} AND s.paid_to_participant_id = ${creditor})
	    OR (s.participant_id = ${creditor} AND s.paid_to_participant_id = ${debtor}))
)`;
}

export const HAS_FOREIGN_DEBT = hasForeignDebtSql("?1", "?2", "?3");

/** Only use an old confirmation to reconstruct a peso total if its currency is still reliable. */
export const CLP_CONFIRMATION_KEY = `CASE
	WHEN r.evidence = 'reconstructed_unverified' AND NOT r.original_currency_uncertain
	THEN r.idempotency_key END`;

/** Transfers have no currency column. Even a released allocation can identify legacy money. */
export const HAS_FOREIGN_ALLOCATION = `EXISTS (
	SELECT 1 FROM reimbursement_allocations a JOIN expenses e ON e.id = a.expense_id
	WHERE a.reimbursement_id = r.id AND e.currency <> 'CLP'
)`;
