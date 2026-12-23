import { expenseActorBatch } from "@/lib/db/expense-history";
import { TEST_HOUSEHOLD_ID } from "./constants";

export interface OffsetActor {
	householdId?: string;
	participantId: string;
	userId: string;
}

/** Writes in one D1 transaction as the acting member, the way the offset service must. */
export function writeAs(
	database: D1Database,
	actor: OffsetActor,
	at: string,
	statements: D1PreparedStatement[],
) {
	return expenseActorBatch(
		database,
		actor.householdId ?? TEST_HOUSEHOLD_ID,
		actor.userId,
		at,
		statements,
	);
}

export interface OffsetProposal {
	amountMinor: number;
	householdId?: string;
	id: string;
	/** The shares of the path in order. Each is described as it is right now. */
	shareIds: string[];
}

/**
 * Proposes an offset: the settlement, one line per share and one row per person in the path. The
 * proposer is a participant like anyone else and has not agreed yet.
 */
export function prepareOffsetProposal(
	database: D1Database,
	proposer: OffsetActor,
	at: string,
	proposal: OffsetProposal,
): D1PreparedStatement[] {
	return [
		database
			.prepare(
				`INSERT INTO settlements
				 (id, household_id, kind, idempotency_key, request_hash, proposed_by, proposed_at)
				 VALUES (?, ?, 'offset', ?, ?, ?, ?)`,
			)
			.bind(
				proposal.id,
				proposal.householdId ?? TEST_HOUSEHOLD_ID,
				`key:${proposal.id}`,
				`hash:${proposal.id}`,
				proposer.participantId,
				at,
			),
		...proposal.shareIds.map((shareId, index) =>
			prepareLine(database, proposal.id, index + 1, shareId, proposal.amountMinor),
		),
		prepareParticipants(database, proposal.id, "debtor_id FROM settlement_lines"),
	];
}

/** One step of the path, describing the share exactly as it is right now. */
export function prepareLine(
	database: D1Database,
	settlementId: string,
	step: number,
	shareId: string,
	amountMinor: number,
) {
	return database
		.prepare(
			`INSERT INTO settlement_lines
			 (settlement_id, step, share_id, expense_id, expense_version, expense_name, expense_date,
			  debtor_id, creditor_id, owed_minor, amount_minor)
			 SELECT ?1, ?2, s.id, e.id, e.version, e.name, e.expense_date, s.participant_id,
			        s.paid_to_participant_id, s.remaining_minor, ?3
			 FROM expense_shares s JOIN expenses e ON e.id = s.expense_id WHERE s.id = ?4`,
		)
		.bind(settlementId, step, amountMinor, shareId);
}

/** Proposes undoing an offset in force. Its participants are those of the offset. */
export function prepareReversalProposal(
	database: D1Database,
	proposer: OffsetActor,
	at: string,
	id: string,
	offsetId: string,
) {
	return [
		database
			.prepare(
				`INSERT INTO settlements
				 (id, household_id, kind, reverses_id, idempotency_key, request_hash, proposed_by, proposed_at)
				 VALUES (?, ?, 'reversal', ?, ?, ?, ?, ?)`,
			)
			.bind(
				id,
				proposer.householdId ?? TEST_HOUSEHOLD_ID,
				offsetId,
				`key:${id}`,
				`hash:${id}`,
				proposer.participantId,
				at,
			),
		prepareParticipants(database, id, "participant_id FROM settlement_participants", offsetId),
	];
}

function prepareParticipants(database: D1Database, id: string, people: string, from: string = id) {
	return database
		.prepare(
			`INSERT INTO settlement_participants (settlement_id, participant_id, joined_at)
			 SELECT ?1, p.id, p.joined_at FROM participants p
			 WHERE p.id IN (SELECT ${people} WHERE settlement_id = ?2)`,
		)
		.bind(id, from);
}

export function prepareAgreement(
	database: D1Database,
	actor: OffsetActor,
	at: string,
	settlementId: string,
) {
	return database
		.prepare(
			"UPDATE settlement_participants SET agreed_at = ? WHERE settlement_id = ? AND participant_id = ?",
		)
		.bind(at, settlementId, actor.participantId);
}

export function prepareApplication(
	database: D1Database,
	actor: OffsetActor,
	at: string,
	settlementId: string,
) {
	return database
		.prepare("UPDATE settlements SET applied_at = ?, applied_by = ? WHERE id = ?")
		.bind(at, actor.participantId, settlementId);
}

export function prepareClosing(
	database: D1Database,
	actor: OffsetActor,
	at: string,
	settlementId: string,
	reason: "declined" | "outdated" | "withdrawn",
) {
	return database
		.prepare("UPDATE settlements SET closed_at = ?, closed_by = ?, close_reason = ? WHERE id = ?")
		.bind(at, actor.participantId, reason, settlementId);
}
