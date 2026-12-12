import "server-only";
import { z } from "zod";
import { getDatabase } from "./bindings";
import { safeDbCall } from "./safe-db-call";
import { expenseActorBatch } from "./expense-history";

export const RestoreImpactSchema = z.object({
	expenseTotalMinor: z.number(),
	obligations: z.array(
		z.object({
			fromParticipantId: z.string(),
			toParticipantId: z.string(),
			amountMinor: z.number(),
		}),
	),
	// Deactivated payer or debtors whose obligations come back with the expense.
	inactiveParticipantIds: z.array(z.string()),
});
export function restoreExpense(
	householdId: string,
	id: string,
	actorUserId: string,
	previewOnly: boolean,
	db = getDatabase(),
	expectedVersion?: number,
) {
	return safeDbCall(async () => {
		const now = new Date().toISOString();
		const statements = [
			db
				.prepare(
					"SELECT id,amount_minor,currency,deleted_at,version FROM expenses WHERE household_id=? AND id=?",
				)
				.bind(householdId, id),
			db
				.prepare(
					`SELECT s.participant_id AS fromParticipantId,s.paid_to_participant_id AS toParticipantId,s.remaining_minor AS amountMinor
				FROM expense_shares s JOIN expenses e ON e.id=s.expense_id WHERE e.household_id=? AND e.id=? AND e.deleted_at IS NOT NULL AND s.remaining_minor>0 ORDER BY s.participant_id`,
				)
				.bind(householdId, id),
			db
				.prepare(
					`SELECT p.id FROM participants p WHERE p.active=0 AND p.household_id=?1 AND p.id IN (
					SELECT e.paid_by_participant_id FROM expenses e WHERE e.household_id=?1 AND e.id=?2 AND e.deleted_at IS NOT NULL
					UNION SELECT s.participant_id FROM expense_shares s JOIN expenses e ON e.id=s.expense_id
					WHERE e.household_id=?1 AND e.id=?2 AND e.deleted_at IS NOT NULL AND s.remaining_minor>0) ORDER BY p.id`,
				)
				.bind(householdId, id),
		];
		if (!previewOnly)
			statements.push(
				db
					.prepare(
						"UPDATE expenses SET deleted_at=NULL,updated_at=? WHERE household_id=? AND id=? AND currency='CLP' AND deleted_at IS NOT NULL AND version=COALESCE(?,version)",
					)
					.bind(now, householdId, id, expectedVersion ?? null),
			);
		const [before, owed, inactive] = previewOnly
			? await db.batch<Record<string, unknown>>(statements)
			: await expenseActorBatch<Record<string, unknown>>(
					db,
					householdId,
					actorUserId,
					now,
					statements,
				);
		const expense = before.results[0];
		if (!expense) return null;
		if (expense.deleted_at !== null && expense.currency !== "CLP")
			return { expenseId: id, status: "unsupported_currency" as const };
		// Read in the same transaction as the update, so this tells whether the update applied.
		const stale = expectedVersion !== undefined && expense.version !== expectedVersion;
		const status =
			expense.deleted_at === null
				? "already_active"
				: previewOnly
					? "preview"
					: stale
						? "version_conflict"
						: "restored";
		return {
			expenseId: id,
			status,
			balanceImpact: RestoreImpactSchema.parse({
				expenseTotalMinor: expense.deleted_at === null ? 0 : expense.amount_minor,
				obligations: owed.results,
				inactiveParticipantIds: inactive.results.map((row) => row.id),
			}),
		} as const;
	});
}
