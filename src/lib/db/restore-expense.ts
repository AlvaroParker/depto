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
	id: string,
	actorUserId: string,
	previewOnly: boolean,
	db = getDatabase(),
) {
	return safeDbCall(async () => {
		const now = new Date().toISOString();
		const statements = [
			db.prepare("SELECT id,amount_minor,deleted_at FROM expenses WHERE id=?").bind(id),
			db
				.prepare(
					`SELECT s.participant_id AS fromParticipantId,s.paid_to_participant_id AS toParticipantId,s.remaining_minor AS amountMinor
				FROM expense_shares s JOIN expenses e ON e.id=s.expense_id WHERE e.id=? AND e.deleted_at IS NOT NULL AND s.remaining_minor>0 ORDER BY s.participant_id`,
				)
				.bind(id),
			db
				.prepare(
					`SELECT p.id FROM participants p WHERE p.active=0 AND p.id IN (
					SELECT e.paid_by_participant_id FROM expenses e WHERE e.id=? AND e.deleted_at IS NOT NULL
					UNION SELECT s.participant_id FROM expense_shares s JOIN expenses e ON e.id=s.expense_id
					WHERE e.id=? AND e.deleted_at IS NOT NULL AND s.remaining_minor>0) ORDER BY p.id`,
				)
				.bind(id, id),
		];
		if (!previewOnly)
			statements.push(
				db
					.prepare(
						"UPDATE expenses SET deleted_at=NULL,updated_at=? WHERE id=? AND deleted_at IS NOT NULL",
					)
					.bind(now, id),
			);
		const [before, owed, inactive] = previewOnly
			? await db.batch<Record<string, unknown>>(statements)
			: await expenseActorBatch<Record<string, unknown>>(db, actorUserId, now, statements);
		const expense = before.results[0];
		if (!expense) return null;
		const status =
			expense.deleted_at === null ? "already_active" : previewOnly ? "preview" : "restored";
		return {
			expenseId: id,
			status,
			balanceImpact: RestoreImpactSchema.parse({
				expenseTotalMinor: expense.deleted_at === null ? 0 : expense.amount_minor,
				obligations: owed.results,
				inactiveParticipantIds: inactive.results.map((row) => row.id),
			}),
		};
	});
}
