import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { HAS_FOREIGN_ALLOCATION, HAS_FOREIGN_DEBT } from "@/lib/db/payment-currency";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";

interface DebtAggregateRow {
	total_amount_minor: number;
	total_expense_count: number;
}

interface DebtExpenseRow {
	expense_date: string;
	id: string;
	name: string;
	share_amount_minor: number;
	share_id: string;
}

export interface DebtBreakdown {
	expenses: DebtExpense[];
	totalAmountMinor: number;
	totalExpenseCount: number;
	/** Transfers in this direction that no expense uses now. The total above does not subtract it. */
	unappliedMinor: number;
	/** The amounts include only CLP. Another currency in either direction blocks transfers. */
	unsupportedCurrency?: boolean;
}

interface DebtExpense {
	expenseDate: string;
	id: string;
	name: string;
	/** What the share still owes. */
	shareAmountMinor: number;
	shareId: string;
}

interface DebtBreakdownInput {
	callerParticipantId: string;
	counterpartyId: string;
	direction: "due_to_caller" | "owed_by_caller";
	householdId: string;
	page: number;
	pageSize: number;
}

const DEBT_FILTER = `FROM expense_shares s
				 JOIN expenses e ON e.id = s.expense_id
				 WHERE e.household_id = ?
				   AND e.deleted_at IS NULL
				   AND e.currency = 'CLP'
				   AND s.status = 'pending'
				   AND s.share_amount_minor > 0
				   AND s.participant_id = ?
				   AND s.paid_to_participant_id = ?`;

export async function findDebtBreakdown(
	input: DebtBreakdownInput,
	database: D1Database = getDatabase(),
): Promise<Result<DebtBreakdown, DbError>> {
	return safeDbCall(async () => {
		const offset = (input.page - 1) * input.pageSize;
		if (!Number.isSafeInteger(offset)) throw new Error("Debt page offset is unsafe.");
		const debtorId =
			input.direction === "due_to_caller" ? input.counterpartyId : input.callerParticipantId;
		const creditorId =
			input.direction === "due_to_caller" ? input.callerParticipantId : input.counterpartyId;
		const [aggregateResult, expensesResult, unappliedResult] = await database.batch([
			database
				.prepare(
					`SELECT COALESCE(SUM(s.remaining_minor), 0) AS total_amount_minor,
					        COUNT(*) AS total_expense_count
					 ${DEBT_FILTER}`,
				)
				.bind(input.householdId, debtorId, creditorId),
			database
				.prepare(
					`SELECT e.id, e.name, e.expense_date, s.id AS share_id,
					        s.remaining_minor AS share_amount_minor
					 ${DEBT_FILTER}
					 ORDER BY e.expense_date DESC, e.created_at DESC, e.id ASC
					 LIMIT ? OFFSET ?`,
				)
				.bind(input.householdId, debtorId, creditorId, input.pageSize, offset),
			database
				.prepare(
					`SELECT COALESCE(SUM(t.unapplied_minor), 0) AS unapplied_minor,
					        ${HAS_FOREIGN_DEBT} AS unsupported_currency
					 FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id = r.id
					 WHERE r.household_id = ?1 AND r.debtor_id = ?2 AND r.creditor_id = ?3
					   AND NOT ${HAS_FOREIGN_ALLOCATION}`,
				)
				.bind(input.householdId, debtorId, creditorId),
		]);
		const unapplied = unappliedResult.results[0] as unknown as {
			unapplied_minor: number;
			unsupported_currency: number;
		};
		if (!Number.isSafeInteger(unapplied.unapplied_minor)) {
			throw new Error("The unapplied amount is unsafe.");
		}
		const aggregate = aggregateResult.results[0] as unknown as DebtAggregateRow | undefined;
		if (
			!aggregate ||
			!Number.isSafeInteger(aggregate.total_amount_minor) ||
			aggregate.total_amount_minor < 0 ||
			!Number.isSafeInteger(aggregate.total_expense_count) ||
			aggregate.total_expense_count < 0
		) {
			throw new Error("Debt aggregate is invalid.");
		}
		const expenses = (expensesResult.results as unknown as DebtExpenseRow[]).map(
			(row): DebtExpense => {
				if (!Number.isSafeInteger(row.share_amount_minor) || row.share_amount_minor <= 0) {
					throw new Error("Debt share is invalid.");
				}
				return {
					expenseDate: row.expense_date,
					id: row.id,
					name: row.name,
					shareAmountMinor: row.share_amount_minor,
					shareId: row.share_id,
				};
			},
		);
		return {
			expenses,
			totalAmountMinor: aggregate.total_amount_minor,
			totalExpenseCount: aggregate.total_expense_count,
			unappliedMinor: unapplied.unapplied_minor,
			...(unapplied.unsupported_currency ? { unsupportedCurrency: true } : {}),
		};
	});
}
