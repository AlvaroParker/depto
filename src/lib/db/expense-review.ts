import "server-only";
import type { ExpenseDetail } from "@/lib/types/expense";
import type { Participant } from "@/lib/types/participant";
import { participantNames } from "@/lib/util/participant-names";

export interface HouseholdBalance {
	active: boolean;
	/** What others still owe them minus what they still owe. */
	balanceMinor: number;
	id: string;
	name: string;
}

/**
 * The net balance of everyone the household has ever had. Former members stay because their parts
 * of past expenses, and whatever is still pending on them, remain part of the accounts.
 */
export async function listHouseholdBalances(
	householdId: string,
	expense: ExpenseDetail,
	database: D1Database,
): Promise<HouseholdBalance[]> {
	const rows = await database
		.prepare(
			`WITH pending AS (
			   SELECT s.participant_id AS debtor, s.paid_to_participant_id AS creditor,
			          s.remaining_minor AS amount
			   FROM expense_shares s
			   JOIN expenses e ON e.id = s.expense_id
			   WHERE e.household_id = ?1 AND e.deleted_at IS NULL AND e.currency = 'CLP'
			     AND s.status = 'pending' AND s.remaining_minor > 0
			 ), movements AS (
			   SELECT creditor AS participant_id, amount FROM pending
			   UNION ALL
			   SELECT debtor, -amount FROM pending
			 )
			 SELECT p.id, p.name, p.slug, p.sort_order AS sortOrder, p.active, COALESCE(SUM(m.amount), 0) AS balance
			 FROM participants p
			 LEFT JOIN movements m ON m.participant_id = p.id
			 WHERE p.household_id = ?1
			 GROUP BY p.id
			 ORDER BY p.sort_order, p.id`,
		)
		.bind(householdId)
		.all<Participant & { active: number; balance: number }>();
	// Use the same roster as the editor, even when the payer has no share.
	const referenced = new Set([
		expense.payer.id,
		...expense.shares.map(({ participant }) => participant.id),
	]);
	const names = participantNames(
		rows.results
			.filter(({ id, active }) => active === 1 || referenced.has(id))
			.map((person) => ({ ...person, active: person.active === 1 })),
	);
	return rows.results.map(({ active, balance, id, name }) => ({
		active: active === 1,
		balanceMinor: balance,
		id,
		name: names.get(id) ?? name,
	}));
}
