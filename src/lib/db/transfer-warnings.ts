import { CLP_CONFIRMATION_KEY, HAS_FOREIGN_ALLOCATION } from "./payment-currency";

/**
 * The same candidate set is checked at write time. ?1 household, ?2 debtor, ?3 creditor.
 *
 * `findSimilarTransfers` narrows it in JS, because SQL cannot tell two things: the Santiago day a
 * payment without a movement date was recorded, and what an older payment that lost part of its
 * money was confirmed for. There is no LIMIT, so what JS discards never hides a real match.
 */
export function similarCandidatesSql(amount: string, paidOn: string) {
	return `SELECT id, paid_on AS paidOn, created_at AS recordedAt, amount_minor AS amountMinor,
		       evidence, ${CLP_CONFIRMATION_KEY} AS idempotencyKey
		FROM reimbursements r
		WHERE household_id = ?1 AND debtor_id = ?2 AND creditor_id = ?3
		  AND (amount_minor = ${amount} OR evidence = 'reconstructed_unverified')
		  AND (${paidOn} IS NULL OR paid_on IS NULL OR paid_on = ${paidOn})
		  AND voided_at IS NULL AND NOT ${HAS_FOREIGN_ALLOCATION}
		ORDER BY created_at DESC, id`;
}

function unappliedFrom(household: string, debtor: string, creditor: string) {
	return `FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id = r.id
	  WHERE r.household_id = ${household} AND r.debtor_id = ${debtor}
	    AND r.creditor_id = ${creditor} AND t.unapplied_minor > 0 AND NOT ${HAS_FOREIGN_ALLOCATION}`;
}

/** Individual payments and exact MCP confirmations review the available amount, including zero. */
export function unappliedAmountSql(household: string, debtor: string, creditor: string) {
	return `(SELECT COALESCE(SUM(t.unapplied_minor), 0) ${unappliedFrom(household, debtor, creditor)})`;
}

/**
 * What `debtor` already sent `creditor` that no expense uses, as the JSON text of `UnappliedMoney`,
 * or NULL when there is none. It matches `findUnappliedMoney`, so a write can compare it with
 * `JSON.stringify` of what was reviewed. Pass SQL bindings such as `?1`, never user input.
 */
export function unappliedMoneySql(household: string, debtor: string, creditor: string) {
	return `(
	SELECT CASE WHEN COUNT(*) > 0 THEN json_object(
	  'amountMinor', SUM(unapplied_minor), 'transferIds', json(json_group_array(id))
	) END
	FROM (
	  SELECT r.id, t.unapplied_minor
	  ${unappliedFrom(household, debtor, creditor)}
	  ORDER BY r.created_at, r.id
	)
)`;
}
