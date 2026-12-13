import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { listExpenses } from "@/lib/db/expenses";
import { readParticipantNames } from "@/lib/db/participants";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { PersonalDebtByParticipant, PersonalDashboardSummary } from "@/lib/types/dashboard";
import type { Participant } from "@/lib/types/participant";

interface ParticipantRow {
	id: string;
	name: string;
	slug: string;
	sort_order: number;
}
interface PersonalAggregateRow {
	amount_due_to_me_minor: number;
	amount_owed_minor: number;
	completed_received_minor: number;
	completed_sent_minor: number;
	due_to_me_expense_count: number;
	expected_spend_minor: number;
	owed_expense_count: number;
	paid_by_me_minor: number;
}
interface PersonalDebtRow extends ParticipantRow {
	unsupported_currency: number;
	amount_due_to_me_minor: number;
	amount_owed_minor: number;
	amount_due_to_me_expense_count: number;
	amount_owed_expense_count: number;
}

export interface DashboardContext {
	currentParticipantId: string;
	database?: D1Database;
	householdId: string;
}

async function getPersonalSummary(
	householdId: string,
	participantId: string,
	database: D1Database,
): Promise<PersonalDashboardSummary> {
	// A payment between reads must not make the total disagree with the people listed below it.
	const totals = database
		.prepare(
			`SELECT
				   COALESCE(SUM(CASE
				     WHEN s.participant_id = ? AND s.status = 'pending' AND s.remaining_minor > 0 THEN s.remaining_minor
				     ELSE 0 END), 0) AS amount_owed_minor,
				   COUNT(DISTINCT CASE
				     WHEN s.participant_id = ? AND s.status = 'pending' AND s.share_amount_minor > 0 THEN s.expense_id END
				   ) AS owed_expense_count,
				   COALESCE(SUM(CASE
				     WHEN s.paid_to_participant_id = ? AND s.status = 'pending' AND s.remaining_minor > 0 THEN s.remaining_minor
				     ELSE 0 END), 0) AS amount_due_to_me_minor,
				   COUNT(DISTINCT CASE
				     WHEN s.paid_to_participant_id = ? AND s.status = 'pending' AND s.share_amount_minor > 0 THEN s.expense_id END
				   ) AS due_to_me_expense_count,
				   COALESCE(SUM(CASE
				     WHEN s.participant_id = ? THEN s.reimbursed_minor
				     ELSE 0 END), 0) AS completed_sent_minor,
				   COALESCE(SUM(CASE
				     WHEN s.paid_to_participant_id = ? THEN s.reimbursed_minor
				     ELSE 0 END), 0) AS completed_received_minor,
				   COALESCE(SUM(CASE
				     WHEN s.participant_id = ? THEN s.share_amount_minor ELSE 0 END), 0
				   ) AS expected_spend_minor,
				   (SELECT COALESCE(SUM(paid_expense.amount_minor), 0)
				    FROM expenses paid_expense
				    WHERE paid_expense.deleted_at IS NULL
				      AND paid_expense.currency = 'CLP'
				      AND paid_expense.paid_by_participant_id = ?
				      AND paid_expense.household_id = ?) AS paid_by_me_minor
				 FROM expense_shares s
				 JOIN expenses e ON e.id = s.expense_id
				 WHERE e.deleted_at IS NULL AND e.currency = 'CLP' AND e.household_id = ?`,
		)
		.bind(
			participantId,
			participantId,
			participantId,
			participantId,
			participantId,
			participantId,
			participantId,
			participantId,
			householdId,
			householdId,
		);
	const breakdown = database
		.prepare(
			`SELECT p.id, p.name, p.slug, p.sort_order,
				        MAX(e.currency <> 'CLP' AND s.remaining_minor > 0) AS unsupported_currency,
				        COALESCE(SUM(CASE WHEN s.participant_id = ? AND e.currency = 'CLP' THEN s.remaining_minor ELSE 0 END), 0)
				          AS amount_owed_minor,
				        COALESCE(SUM(CASE WHEN s.paid_to_participant_id = ? AND e.currency = 'CLP' THEN s.remaining_minor ELSE 0 END), 0)
				          AS amount_due_to_me_minor,
				        COUNT(DISTINCT CASE WHEN s.participant_id = ? AND e.currency = 'CLP' THEN s.expense_id END)
				          AS amount_owed_expense_count,
				        COUNT(DISTINCT CASE WHEN s.paid_to_participant_id = ? AND e.currency = 'CLP' THEN s.expense_id END)
				          AS amount_due_to_me_expense_count
				 FROM expense_shares s
				 JOIN expenses e ON e.id = s.expense_id AND e.deleted_at IS NULL AND e.household_id = ?
				 JOIN participants p ON p.id = CASE
				   WHEN s.participant_id = ? THEN s.paid_to_participant_id
				   ELSE s.participant_id
				 END
				 WHERE s.status = 'pending'
				   AND s.share_amount_minor > 0
				   AND (s.participant_id = ? OR s.paid_to_participant_id = ?)
				 GROUP BY p.id, p.name, p.slug, p.sort_order
				 ORDER BY amount_owed_minor + amount_due_to_me_minor DESC, p.sort_order ASC, p.id ASC`,
		)
		.bind(
			participantId,
			participantId,
			participantId,
			participantId,
			householdId,
			participantId,
			participantId,
			participantId,
		);
	const [[aggregate, debtResult], recentResult, names] = await Promise.all([
		database.batch([totals, breakdown]),
		listExpenses(
			{ page: 1, pageSize: 5 },
			{ database, householdId, participantScopeId: participantId },
		),
		readParticipantNames(database, householdId),
	]);
	if (recentResult.err) throw recentResult.val.cause;
	const labelled = (person: Participant): Participant => ({
		...person,
		name: names.participants.get(person.id) ?? person.name,
	});
	const values = (aggregate.results[0] as PersonalAggregateRow | undefined) ?? {
		amount_due_to_me_minor: 0,
		amount_owed_minor: 0,
		completed_received_minor: 0,
		completed_sent_minor: 0,
		due_to_me_expense_count: 0,
		expected_spend_minor: 0,
		owed_expense_count: 0,
		paid_by_me_minor: 0,
	};
	return {
		amountDueToMeMinor: values.amount_due_to_me_minor,
		amountOwedMinor: values.amount_owed_minor,
		debtsByParticipant: (debtResult.results as PersonalDebtRow[]).map(
			(row): PersonalDebtByParticipant => ({
				...(row.unsupported_currency ? { unsupportedCurrency: true } : {}),
				amountDueToMeMinor: row.amount_due_to_me_minor,
				amountDueToMeExpenseCount: row.amount_due_to_me_expense_count,
				amountOwedMinor: row.amount_owed_minor,
				amountOwedExpenseCount: row.amount_owed_expense_count,
				participant: labelled({
					id: row.id,
					name: row.name,
					slug: row.slug,
					sortOrder: row.sort_order,
				}),
			}),
		),
		dueToMeExpenseCount: values.due_to_me_expense_count,
		expectedSpendMinor: values.expected_spend_minor,
		owedExpenseCount: values.owed_expense_count,
		participantId,
		recentExpenses: recentResult.val.expenses.map((expense) => ({
			...expense,
			payer: labelled(expense.payer),
		})),
		spentSoFarMinor:
			values.paid_by_me_minor - values.completed_received_minor + values.completed_sent_minor,
		view: "personal",
	};
}

export async function getDashboardSummary({
	householdId,
	currentParticipantId,
	database = getDatabase(),
}: DashboardContext): Promise<Result<PersonalDashboardSummary, DbError>> {
	return safeDbCall(() => getPersonalSummary(householdId, currentParticipantId, database));
}
