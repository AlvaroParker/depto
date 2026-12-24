import "server-only";

/**
 * Old expenses in another currency have no exchange rate, so their amounts can neither be added to
 * pesos nor shown as pesos. Whoever leaves can see them, but not settle them here.
 */

/**
 * The currency of a transfer `r`, which has no column of its own. Every expense it ever paid counts,
 * even if that money was released since.
 */
export const TRANSFER_CURRENCY = `COALESCE((SELECT e.currency FROM reimbursement_allocations a
	JOIN expenses e ON e.id = a.expense_id
	WHERE a.reimbursement_id = r.id AND e.currency <> 'CLP' ORDER BY a.id LIMIT 1), 'CLP')`;

/** Something a final statement would have to add up, paid or not, is in another currency. */
export function foreignAccountsStatement(
	database: D1Database,
	householdId: string,
	participantId: string,
) {
	return database
		.prepare(
			`SELECT 1 WHERE EXISTS (
			   SELECT 1 FROM expenses e JOIN expense_shares s ON s.expense_id = e.id
			   WHERE e.household_id = ?1 AND e.deleted_at IS NULL AND e.currency <> 'CLP'
			     AND s.share_amount_minor > 0
			     AND ?2 IN (s.participant_id, e.paid_by_participant_id)
			 ) OR EXISTS (
			   SELECT 1 FROM reimbursements r WHERE r.household_id = ?1
			     AND ?2 IN (r.debtor_id, r.creditor_id) AND ${TRANSFER_CURRENCY} <> 'CLP'
			 )`,
		)
		.bind(householdId, participantId);
}
