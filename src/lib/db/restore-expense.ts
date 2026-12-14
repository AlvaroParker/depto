import "server-only";
import { z } from "zod";
import { getDatabase } from "./bindings";
import { safeDbCall } from "./safe-db-call";
import { expenseActorBatch } from "./expense-history";
import { applyPaymentCredit, restorationCredits } from "./payment-credit";

// The web review includes the payer even when they have no share, and people who already paid
// in full. Use the very same population for the membership check in the conditional UPDATE.
const restorationParticipantsSql = `
	SELECT p.id, p.active, s.share_amount_minor AS shareMinor,
	       s.reimbursed_minor + COALESCE(c.credit,0) AS paidMinor,
	       s.remaining_minor - COALESCE(c.credit,0) AS remainingMinor, s.paid_to_participant_id AS creditorId,
	       COALESCE(c.credit,0) AS credit
	FROM expenses e
	JOIN participants p ON p.household_id = e.household_id
	LEFT JOIN expense_shares s ON s.expense_id = e.id AND s.participant_id = p.id
	LEFT JOIN (SELECT share_id,SUM(available) AS credit FROM
	  (${restorationCredits("?2", "(SELECT deleted_at FROM expenses WHERE id=?2)")}) GROUP BY share_id) c
	  ON c.share_id=s.id
	WHERE e.household_id = ?1 AND e.id = ?2 AND e.deleted_at IS NOT NULL
	  AND (p.id = e.paid_by_participant_id OR s.id IS NOT NULL)`;

/**
 * Leaves out who is active. A review takes that from the roster that names these people, because
 * someone can leave or rejoin between the two reads.
 */
export async function readRestorationParticipants(db: D1Database, householdId: string, id: string) {
	const rows = await db
		.prepare(
			`SELECT id, shareMinor, paidMinor, remainingMinor, creditorId, credit
			 FROM (${restorationParticipantsSql}) ORDER BY id`,
		)
		.bind(householdId, id)
		.all<{
			id: string;
			credit: number;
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
	expectedCredits: [string, number][] = [],
) {
	return safeDbCall(async () => {
		const now = new Date().toISOString();
		const deletedAt = previewOnly
			? null
			: await db
					.prepare("SELECT deleted_at FROM expenses WHERE household_id=? AND id=?")
					.bind(householdId, id)
					.first<string>("deleted_at");
		const statements = [
			db
				.prepare(
					"SELECT id,amount_minor,currency,deleted_at,version FROM expenses WHERE household_id=? AND id=?",
				)
				.bind(householdId, id),
			db
				.prepare(
					`SELECT id AS fromParticipantId,creditorId AS toParticipantId,remainingMinor AS amountMinor
				FROM (${restorationParticipantsSql}) WHERE remainingMinor>0 ORDER BY id`,
				)
				.bind(householdId, id),
			db
				.prepare(
					`SELECT p.id FROM participants p WHERE p.active=0 AND p.household_id=?1 AND p.id IN (
					SELECT e.paid_by_participant_id FROM expenses e WHERE e.household_id=?1 AND e.id=?2 AND e.deleted_at IS NOT NULL
					UNION SELECT id FROM (${restorationParticipantsSql}) WHERE remainingMinor>0) ORDER BY p.id`,
				)
				.bind(householdId, id),
		];
		// Membership changes do not bump the expense version. Compare sets in both directions.
		// MCP does not send a reviewed version and retains its unversioned restore semantics.
		if (!previewOnly)
			statements.push(
				db
					.prepare(
						`WITH people AS MATERIALIZED (${restorationParticipantsSql}),
						inactive AS (SELECT id FROM people WHERE active = 0)
						 UPDATE expenses SET deleted_at = NULL, updated_at = ?3
						 WHERE household_id = ?1 AND id = ?2 AND currency = 'CLP' AND deleted_at IS NOT NULL
						   AND version = COALESCE(?4, version) AND deleted_at=?6
						   AND (?4 IS NULL OR ?7=(SELECT json_group_array(json_array(id,credit) ORDER BY id) FROM people WHERE credit>0))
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
						deletedAt,
						JSON.stringify(expectedCredits),
					),
				...applyPaymentCredit(db, id, now, actorUserId, {
					kind: "restore",
					deletedAt: deletedAt ?? "",
				}),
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
