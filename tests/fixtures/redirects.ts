import {
	prepareAgreement,
	prepareApplication,
	prepareOffsetProposal,
	prepareReversalProposal,
	writeAs,
	type OffsetActor,
} from "./debt-offsets";

async function signers(db: D1Database, settlementId: string) {
	return (
		await db
			.prepare(
				`SELECT p.id AS participantId, p.user_id AS userId, p.household_id AS householdId
				FROM settlement_participants m JOIN participants p ON p.id = m.participant_id
				JOIN settlements s ON s.id = m.settlement_id
				WHERE m.settlement_id = ? ORDER BY p.id = s.proposed_by DESC, p.id`,
			)
			.bind(settlementId)
			.all<OffsetActor>()
	).results;
}

/** Create a complete chain of reviewed debts before its first signature. */
export async function proposeTestRedirect(
	db: D1Database,
	shareIds: string[],
	amountMinor: number,
	at: string,
) {
	const id = crypto.randomUUID();
	const payer = await db
		.prepare(
			`SELECT p.id AS participantId, p.user_id AS userId, p.household_id AS householdId
			FROM participants p JOIN expense_shares s ON s.participant_id = p.id WHERE s.id = ?`,
		)
		.bind(shareIds[0])
		.first<OffsetActor>();
	if (!payer) throw new Error("Missing payer for test redirect");
	await writeAs(db, payer, at, [
		...prepareOffsetProposal(db, payer, at, {
			id,
			amountMinor,
			shareIds,
			householdId: payer.householdId,
		}),
		db
			.prepare(
				`INSERT INTO settlement_redirects (settlement_id, payer_id, recipient_id)
			SELECT settlement_id, ?, creditor_id FROM settlement_lines
			WHERE settlement_id = ? ORDER BY step DESC LIMIT 1`,
			)
			.bind(payer.participantId, id),
		// The offset fixture only enrolled debtors. The last recipient must also sign.
		db
			.prepare(
				`INSERT INTO settlement_participants (settlement_id, participant_id, joined_at)
			SELECT d.settlement_id, p.id, p.joined_at FROM settlement_redirects d
			JOIN participants p ON p.id = d.recipient_id WHERE d.settlement_id = ?`,
			)
			.bind(id),
	]);
	return id;
}

/** Sign one chain as each participant in turn. No payment has been recorded yet. */
export async function approveTestRedirect(
	db: D1Database,
	shareIds: string[],
	amountMinor: number,
	at: string,
) {
	const id = await proposeTestRedirect(db, shareIds, amountMinor, at);
	for (const actor of await signers(db, id)) {
		await writeAs(db, actor, at, [prepareAgreement(db, actor, at, id)]);
	}
	return id;
}

export function prepareRedirectPayment(
	db: D1Database,
	settlementId: string,
	transferId: string,
	at: string,
	paidOn: string,
) {
	return db
		.prepare(
			`INSERT INTO reimbursements
		 (id, household_id, user_id, debtor_id, creditor_id, idempotency_key, request_hash,
		  amount_minor, created_at, paid_on)
		 SELECT ?1, p.household_id, p.user_id, d.payer_id, d.recipient_id, ' redirect:' || ?2,
		        ?1, l.amount_minor, ?3, ?4
		 FROM settlement_redirects d JOIN participants p ON p.id = d.payer_id
		 JOIN settlement_lines l ON l.settlement_id = d.settlement_id AND l.step = 1
		 WHERE d.settlement_id = ?2`,
		)
		.bind(transferId, settlementId, at, paidOn);
}

export function prepareRedirectResolution(
	db: D1Database,
	settlementId: string,
	at: string,
	resolution: "applied" | "unapplied" | "recorded" | "not_sent",
	transferId: string | null,
) {
	return db
		.prepare(
			`UPDATE settlement_redirects SET resolved_at = ?, resolution = ?, reimbursement_id = ?
		WHERE settlement_id = ?`,
		)
		.bind(at, resolution, transferId, settlementId);
}

export async function applyTestRedirect(
	db: D1Database,
	shareIds: string[],
	amountMinor: number,
	at: string,
	paidOn: string,
) {
	const settlementId = await approveTestRedirect(db, shareIds, amountMinor, at);
	const transferId = crypto.randomUUID();
	const [payer] = await signers(db, settlementId);
	await writeAs(db, payer, at, [
		prepareRedirectPayment(db, settlementId, transferId, at, paidOn),
		prepareRedirectResolution(db, settlementId, at, "applied", transferId),
	]);
	return { settlementId, transferId };
}

export async function reverseTestRedirect(db: D1Database, settlementId: string, at: string) {
	const actors = await signers(db, settlementId);
	const id = crypto.randomUUID();
	for (const actor of actors) {
		const statements =
			actor === actors[0] ? prepareReversalProposal(db, actor, at, id, settlementId) : [];
		statements.push(prepareAgreement(db, actor, at, id));
		if (actor === actors.at(-1)) statements.push(prepareApplication(db, actor, at, id));
		await writeAs(db, actor, at, statements);
	}
	return id;
}
