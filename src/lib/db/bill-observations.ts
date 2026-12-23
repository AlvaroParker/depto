import "server-only";
import { getDatabase } from "./bindings";
import { activeParticipantIdSql } from "./membership-sql";
import { safeDbCall } from "./safe-db-call";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { MemberActor, OAuthActor } from "@/lib/types/actor";
import type {
	AppliedNotice,
	BillNoticesInbox,
	BillObservation,
	BillObservationInput,
} from "@/lib/types/bill-observations";
import { createId } from "@/lib/util/ids";

// A renewed grant for the same client and member must still recognize a retry.
// Retain the original grant for attribution, never the raw source key.
export function recordBillObservation(
	actor: OAuthActor,
	input: BillObservationInput,
	db = getDatabase(),
) {
	return safeDbCall(async () => {
		if (!actor.scopes.has("bills:observe")) return null;
		const source = [
			actor.householdId,
			actor.userId,
			actor.clientId,
			await sha256Base64Url(input.idempotencyKey),
			input.version,
			actor.grantId,
			actor.participantId,
		];
		const allowed = `EXISTS (
			SELECT 1 FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id
			WHERE g.id=?6 AND g.household_id=?1 AND g.user_id=?2 AND g.client_id=?3
			AND g.revoked_at IS NULL AND c.revoked_at IS NULL
			AND instr(' ' || g.scopes || ' ', ' bills:observe ') > 0
			AND instr(' ' || c.scopes || ' ', ' bills:observe ') > 0
			AND ?7 IN (${activeParticipantIdSql("?1", "?2")})
		)`;
		const identity = "household_id=?1 AND submitted_by=?2 AND client_id=?3 AND source_hash=?4";
		const values = [
			input.providerName,
			input.reference ?? null,
			input.month ?? null,
			input.amountMinor,
			input.dueDate ?? null,
		];
		const id = createId();
		// An insert and a replay check share one snapshot. Neither branch reads the bill or review.
		const [, match] = await db.batch<{ id: string }>([
			db
				.prepare(
					`INSERT INTO bill_observations
				(household_id,submitted_by,client_id,source_hash,source_version,grant_id,
				provider,reference,suggested_period,amount_minor,due_date,id,received_at)
				SELECT ?1,?2,?3,?4,?5,?6,?8,?9,?10,?11,?12,?13,?14
				WHERE ${allowed} AND (?5=1 OR EXISTS (
					SELECT 1 FROM bill_observations WHERE ${identity} AND source_version=?5-1
				))
				ON CONFLICT(household_id,submitted_by,client_id,source_hash,source_version) DO NOTHING`,
				)
				.bind(...source, ...values, id, new Date().toISOString()),
			db
				.prepare(
					`SELECT id FROM bill_observations WHERE ${identity} AND source_version=?5
				AND ${allowed} AND provider=?8 AND reference IS ?9 AND suggested_period IS ?10
				AND amount_minor=?11 AND due_date IS ?12`,
				)
				.bind(...source, ...values),
		]);
		const observationId = match.results[0]?.id;
		return observationId
			? { observationId, version: input.version, replayed: observationId !== id }
			: null;
	});
}

// Both the review and the conditional write compare against the last application of this
// source, even across reconnects, intervening dismissals and changes to the suggested month.
export const previousApplicationJoin = `LEFT JOIN bill_observations previous ON previous.id=(
	SELECT h.id FROM bill_observations h
	WHERE h.household_id=o.household_id AND h.submitted_by=o.submitted_by
	AND h.client_id=o.client_id AND h.source_hash=o.source_hash
	AND h.source_version<o.source_version AND h.period IS NOT NULL
	ORDER BY h.source_version DESC LIMIT 1
)`;

type PendingRow = Omit<BillObservation, "previous"> & {
	previousMonth: string | null;
	previousRuleId: string | null;
	previousLabel: string | null;
};

/** Review is global to the house. Only the latest applied notice per bill belongs to this period. */
export function listBillObservations(actor: MemberActor, month: string, db = getDatabase()) {
	return safeDbCall(async () => {
		const [rows, history] = await db.batch([
			db
				.prepare(
					`SELECT o.id,o.source_version AS version,o.provider AS providerName,
			o.reference,o.suggested_period AS month,o.amount_minor AS amountMinor,o.due_date AS dueDate,
			o.received_at AS receivedAt,c.name AS clientName,p.id AS submitterId,p.name AS submitter,
			previous.period AS previousMonth,previous.rule_key AS previousRuleId,
			json_extract(b.snapshot,'$.label') AS previousLabel
			FROM pending_bill_observations o JOIN oauth_clients c ON c.id=o.client_id
			JOIN participants p ON p.household_id=o.household_id AND p.user_id=o.submitted_by
			${previousApplicationJoin}
			LEFT JOIN household_bills b ON b.household_id=o.household_id
				AND b.period=previous.period AND b.rule_key=previous.rule_key
			WHERE o.household_id=?1 AND ?3 IN (${activeParticipantIdSql("?1", "?2")})
			ORDER BY o.received_at,o.id LIMIT 21`,
				)
				.bind(actor.householdId, actor.userId, actor.participantId),
			db
				.prepare(
					`SELECT o.rule_key AS ruleId,c.name AS clientName,p.id AS submitterId,p.name AS submitter,
				r.id AS reviewerId,r.name AS reviewer,o.amount_minor AS amountMinor,o.reviewed_at AS reviewedAt
				FROM bill_observations o JOIN oauth_clients c ON c.id=o.client_id
				JOIN participants p ON p.household_id=o.household_id AND p.user_id=o.submitted_by
				JOIN participants r ON r.household_id=o.household_id AND r.user_id=o.reviewed_by
				WHERE o.household_id=?1 AND ?3 IN (${activeParticipantIdSql("?1", "?2")})
				AND o.period=?4 AND o.id=(
					SELECT id FROM bill_observations h WHERE h.household_id=?1 AND h.period=?4
					AND h.rule_key=o.rule_key ORDER BY h.reviewed_at DESC,h.rowid DESC LIMIT 1
				)`,
				)
				.bind(actor.householdId, actor.userId, actor.participantId, month),
		]);
		return {
			items: (rows.results.slice(0, 20) as PendingRow[]).map(
				({ previousMonth: month, previousRuleId: ruleId, previousLabel: label, ...notice }) => ({
					...notice,
					previous: month && ruleId && label ? { month, ruleId, label } : null,
				}),
			),
			more: rows.results.length > 20,
			applied: history.results as AppliedNotice[],
		} satisfies BillNoticesInbox;
	});
}

export function dismissBillObservation(actor: MemberActor, id: string, db = getDatabase()) {
	return safeDbCall(async () => {
		const result = await db
			.prepare(
				`UPDATE bill_observations SET reviewed_by=?2,reviewed_at=?5
			WHERE id=?4 AND household_id=?1 AND ?3 IN (${activeParticipantIdSql("?1", "?2")})
			AND EXISTS (SELECT 1 FROM pending_bill_observations WHERE id=?4 AND household_id=?1)`,
			)
			.bind(actor.householdId, actor.userId, actor.participantId, id, new Date().toISOString())
			.run();
		return result.meta.changes === 1;
	});
}
