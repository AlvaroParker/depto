import "server-only";
import { z } from "zod";
import { getDatabase } from "./bindings";
import { activeParticipantIdSql } from "./membership-sql";
import { safeDbCall } from "./safe-db-call";

export function isExpenseActorForbidden(cause: unknown) {
	return String(cause).includes("active_expense_actor");
}

// The subquery returns NULL if access changed since authentication. The active_expense_actor
// constraint then aborts the D1 transaction, including all financial and history writes.
export async function expenseActorBatch<T = unknown>(
	db: D1Database,
	householdId: string,
	userId: string,
	at: string,
	statements: D1PreparedStatement[],
	requireAdmin = false,
) {
	const result = await db.batch<T>([
		db
			.prepare(
				`INSERT INTO expense_history_actor (singleton,user_id,occurred_at,participant_id)
				 VALUES (1, ?2, ?3, (${activeParticipantIdSql("?1", "?2", requireAdmin)}))`,
			)
			.bind(householdId, userId, at),
		...statements,
		db.prepare("DELETE FROM expense_history_actor WHERE singleton=1"),
	]);
	return result.slice(1, -1);
}

export const ExpenseHistoryQuery = z.object({
	expenseId: z.string().min(1),
	beforeEventId: z.number().int().positive().optional(),
	limit: z.number().int().min(1).max(100).default(25),
});
export const ExpenseHistoryEvent = z.object({
	eventId: z.number(),
	action: z.string(),
	at: z.string(),
	actorUserId: z.string().nullable(),
	actorName: z.string().nullable(),
	before: z.record(z.string(), z.unknown()).nullable(),
	after: z.record(z.string(), z.unknown()).nullable(),
});
export function getExpenseHistory(
	householdId: string,
	input: z.infer<typeof ExpenseHistoryQuery>,
	db = getDatabase(),
) {
	return safeDbCall(async () => {
		// History of an expense in another household reads exactly like a missing expense.
		const owned = await db
			.prepare("SELECT id FROM expenses WHERE household_id=? AND id=?")
			.bind(householdId, input.expenseId)
			.first();
		if (!owned) return null;
		const rows = await db
			.prepare(
				`SELECT h.id AS eventId,h.action,h.occurred_at AS at,h.actor_user_id AS actorUserId,p.name AS actorName,
			h.before_json AS beforeJson,h.after_json AS afterJson
			FROM expense_history h
			LEFT JOIN participants p ON p.household_id=? AND p.user_id=h.actor_user_id
			WHERE h.expense_id=? AND (? IS NULL OR h.id<?) ORDER BY h.id DESC LIMIT ?`,
			)
			.bind(
				householdId,
				input.expenseId,
				input.beforeEventId ?? null,
				input.beforeEventId ?? null,
				input.limit + 1,
			)
			.all<{ beforeJson: string | null; afterJson: string | null }>();
		const events = rows.results.slice(0, input.limit).map((row) =>
			ExpenseHistoryEvent.parse({
				...row,
				before: row.beforeJson ? JSON.parse(row.beforeJson) : null,
				after: row.afterJson ? JSON.parse(row.afterJson) : null,
			}),
		);
		return {
			events,
			nextBeforeEventId: rows.results.length > input.limit ? events.at(-1)!.eventId : null,
		};
	});
}
