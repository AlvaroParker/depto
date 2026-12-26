import "server-only";
import type { MemberActor } from "@/lib/types/actor";
import { getDatabase } from "./bindings";
import { activeParticipantIdSql } from "./membership-sql";
import { safeDbCall } from "./safe-db-call";

/** Keep display numbers stable when a duplicate is deleted or belongs to another
 * member. Only a number can be added to a purchase already in the caller's report.
 */
export function reportPurchaseNumbers(actor: MemberActor, database = getDatabase()) {
	return safeDbCall(async () => {
		const rows = await database
			.prepare(
				`SELECT id, ordinal FROM (
				SELECT id, ROW_NUMBER() OVER same_day AS ordinal,
					COUNT(*) OVER same_day AS copies
				FROM expenses WHERE household_id=?1
				AND ?2 IN (${activeParticipantIdSql("?1", "?3")})
				WINDOW same_day AS (PARTITION BY expense_date, name ORDER BY created_at, id
					ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
			) WHERE copies > 1`,
			)
			.bind(actor.householdId, actor.participantId, actor.userId)
			.all<{ id: string; ordinal: number }>();
		return new Map(rows.results.map((row) => [row.id, row.ordinal]));
	});
}

/** The preview scope can warn about a payment or inconsistent creditor without
 * naming an agreement, other signers or any unrelated purchase.
 */
export function readPreviewNotes(actor: MemberActor, recipient: string, database = getDatabase()) {
	return safeDbCall(() =>
		database
			.prepare(
				`SELECT EXISTS (SELECT 1 FROM pending_redirects
			WHERE household_id=?1 AND payer_id=?2 AND ?3 IN (recipient_id,creditor_id)) AS pending,
			EXISTS (SELECT 1 FROM expense_shares s JOIN expenses e ON e.id=s.expense_id
			WHERE e.household_id=?1 AND e.deleted_at IS NULL AND s.remaining_minor>0
			  AND s.paid_to_participant_id IS NOT e.paid_by_participant_id
			  AND ((s.participant_id=?2 AND ?3 IN (s.paid_to_participant_id,e.paid_by_participant_id))
			    OR (s.participant_id=?3 AND ?2 IN (s.paid_to_participant_id,e.paid_by_participant_id)))) AS conflict
			WHERE ?2 IN (${activeParticipantIdSql("?1", "?4")})`,
			)
			.bind(actor.householdId, actor.participantId, recipient, actor.userId)
			.first<{ pending: number; conflict: number }>(),
	);
}
