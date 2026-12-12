import "server-only";
import { z } from "zod";
import { getDatabase } from "./bindings";
import { safeDbCall } from "./safe-db-call";
import { expenseActorBatch } from "./expense-history";

// The web review includes the payer even when they have no share, and people who already paid
// in full. Use the very same population for the membership check in the conditional UPDATE.
const restorationParticipantsSql = `
	SELECT p.id, p.active, s.share_amount_minor AS shareMinor, s.reimbursed_minor AS paidMinor,
	       s.remaining_minor AS remainingMinor, s.paid_to_participant_id AS creditorId
	FROM expenses e
	JOIN participants p ON p.household_id = e.household_id
	LEFT JOIN expense_shares s ON s.expense_id = e.id AND s.participant_id = p.id
	WHERE e.household_id = ?1 AND e.id = ?2 AND e.deleted_at IS NOT NULL
	  AND (p.id = e.paid_by_participant_id OR s.id IS NOT NULL)`;

/**
 * Leaves out who is active. A review takes that from the roster that names these people, because
 * someone can leave or rejoin between the two reads.
 */
export async function readRestorationParticipants(db: D1Database, householdId: string, id: string) {
	const rows = await db
		.prepare(
			`SELECT id, shareMinor, paidMinor, remainingMinor, creditorId
			 FROM (${restorationParticipantsSql}) ORDER BY id`,
		)
		.bind(householdId, id)
		.all<{
			id: string;
			shareMinor: number | null;
			paidMinor: number | null;
			remainingMinor: number | null;
			creditorId: string | null;
		}>();
	return rows.results;
}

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
	expectedInactiveParticipantIds: string[] = [],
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
		// Membership changes do not bump the expense version. Compare sets in both directions.
		// MCP does not send a reviewed version and retains its unversioned restore semantics.
		if (!previewOnly)
			statements.push(
				db
					.prepare(
						`WITH inactive AS (SELECT id FROM (${restorationParticipantsSql}) WHERE active = 0)
						 UPDATE expenses SET deleted_at = NULL, updated_at = ?3
						 WHERE household_id = ?1 AND id = ?2 AND currency = 'CLP' AND deleted_at IS NOT NULL
						   AND version = COALESCE(?4, version)
						   AND (?5 IS NULL OR (
						     (SELECT COUNT(*) FROM inactive) = json_array_length(?5)
						     AND NOT EXISTS (SELECT id FROM inactive EXCEPT SELECT value FROM json_each(?5))
						   ))
						 RETURNING id`,
					)
					.bind(
						householdId,
						id,
						now,
						expectedVersion ?? null,
						expectedVersion === undefined ? null : JSON.stringify(expectedInactiveParticipantIds),
					),
			);
		const [before, owed, inactive, updated] = previewOnly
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
		const conflict =
			expense.version === expectedVersion ? "membership_conflict" : "version_conflict";
		// A retry of a committed restore has zero impact, even if membership changed since.
		const status =
			expense.deleted_at === null
				? "already_active"
				: previewOnly
					? "preview"
					: updated.results.length
						? "restored"
						: conflict;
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
