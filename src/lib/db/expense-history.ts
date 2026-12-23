import "server-only";
import { z } from "zod";
import type { AllocatedReceipt } from "@/lib/types/itemization";
import { getDatabase } from "./bindings";
import { activeParticipantIdSql, actorParticipantIdSql } from "./membership-sql";
import { safeDbCall } from "./safe-db-call";
import type { MemberActor } from "@/lib/types/actor";

export function isExpenseActorForbidden(cause: unknown) {
	return String(cause).includes("active_expense_actor");
}

/** The change would alter an expense that a departure agreement created, so nothing was written. */
export function isAgreedExpenseChange(cause: unknown) {
	return String(cause).includes("departure_agreed_expense");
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
	return participantBatch<T>(
		db,
		activeParticipantIdSql("?1", "?2", requireAdmin),
		{ householdId, userId },
		at,
		statements,
	);
}

/**
 * Like `expenseActorBatch`, but someone whose access ended can also act, only as a former member.
 * Use it only where every statement is limited to the actor's own obligations.
 */
export async function ledgerActorBatch<T = unknown>(
	db: D1Database,
	actor: MemberActor,
	at: string,
	statements: D1PreparedStatement[],
) {
	return participantBatch<T>(
		db,
		actorParticipantIdSql(actor, "?1", "?2") + " AND actor.id=?4",
		actor,
		at,
		statements,
	);
}

async function participantBatch<T>(
	db: D1Database,
	participantIdSql: string,
	actor: Pick<MemberActor, "householdId" | "userId"> & Partial<Pick<MemberActor, "participantId">>,
	at: string,
	statements: D1PreparedStatement[],
) {
	const result = await db.batch<T>([
		db
			.prepare(
				`INSERT INTO expense_history_actor (singleton,user_id,occurred_at,participant_id)
				 VALUES (1, ?2, ?3, (${participantIdSql}))`,
			)
			.bind(
				actor.householdId,
				actor.userId,
				at,
				...("participantId" in actor ? [actor.participantId] : []),
			),
		...statements,
		db.prepare("DELETE FROM expense_history_actor WHERE singleton=1"),
	]);
	return result.slice(1, -1);
}

type StoredItem = AllocatedReceipt["items"][number];
/** The fields the history_item_edits trigger compares. Any change in them is already recorded. */
const triggerItemFields = [
	"label",
	"netAmountMinor",
	"participantIds",
	"discountMinor",
	"finalAmountMinor",
	"shareAllocations",
] as const satisfies readonly (keyof StoredItem)[];
const detailItemFields = [
	"originalAmountMinor",
	"lineDiscountMinor",
	"type",
	"product",
] as const satisfies readonly (keyof StoredItem)[];

/**
 * Records line edits that only touch the original price, the line's own discount, whether it is a
 * charge, or the details of its product. They leave every amount as it was, so the trigger from
 * before those fields misses them.
 */
export function prepareItemDetailHistory(
	db: D1Database,
	expenseId: string,
	before: AllocatedReceipt | null | undefined,
	after: AllocatedReceipt | null | undefined,
	userId: string,
	at: string,
): D1PreparedStatement[] {
	const stored = new Map(before?.items.map((item) => [item.id, item]));
	const differs = (a: StoredItem, b: StoredItem, fields: readonly (keyof StoredItem)[]) =>
		fields.some((field) => JSON.stringify(a[field]) !== JSON.stringify(b[field]));
	const edits = (after?.items ?? []).flatMap((item) => {
		const previous = stored.get(item.id);
		return previous &&
			differs(previous, item, detailItemFields) &&
			!differs(previous, item, triggerItemFields)
			? [{ after: item, before: previous }]
			: [];
	});
	if (edits.length === 0) return [];
	return [
		db
			.prepare(
				`INSERT INTO expense_history(expense_id,actor_user_id,occurred_at,action,before_json,after_json)
				 SELECT ?, ?, ?, 'item_updated', json_extract(value,'$.before'), json_extract(value,'$.after')
				 FROM json_each(?)`,
			)
			.bind(expenseId, userId, at, JSON.stringify(edits)),
	];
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
/** MCP supplies its viewer for raw events. The server-side history renderer needs
 * the original keys to group corrections, and only returns formatted summaries. */
export function getExpenseHistory(
	householdId: string,
	input: z.infer<typeof ExpenseHistoryQuery>,
	db = getDatabase(),
	viewerId?: string,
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
			CASE WHEN hidden.reimbursement_id IS NOT NULL THEN json_remove(h.before_json,'$.reimbursementId')
				ELSE h.before_json END AS beforeJson,
			CASE WHEN hidden.reimbursement_id IS NOT NULL THEN json_remove(h.after_json,'$.reimbursementId')
				WHEN h.action IN ('settlement_applied','settlement_reversed','share_updated')
			         AND EXISTS (SELECT 1 FROM settlement_redirects d WHERE d.settlement_id=h.after_json->>'settlementId')
			     THEN json_set(h.after_json,'$.redirect',json('true')) ELSE h.after_json END AS afterJson
			FROM expense_history h
			LEFT JOIN settlement_redirects hidden ON hidden.reimbursement_id=h.after_json->>'reimbursementId'
				AND hidden.resolution IN ('applied','unapplied')
				AND ?1 NOT IN (hidden.payer_id,hidden.recipient_id)
			LEFT JOIN participants p ON p.household_id=? AND p.user_id=h.actor_user_id
			WHERE h.expense_id=? AND (? IS NULL OR h.id<?) ORDER BY h.id DESC LIMIT ?`,
			)
			.bind(
				viewerId ?? null,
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
