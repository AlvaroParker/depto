import { HAS_FOREIGN_ALLOCATION } from "./payment-currency";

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
	  FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id = r.id
	  WHERE r.household_id = ${household} AND r.debtor_id = ${debtor}
	    AND r.creditor_id = ${creditor} AND t.unapplied_minor > 0 AND NOT ${HAS_FOREIGN_ALLOCATION}
	  ORDER BY r.created_at, r.id
	)
)`;
}
