import {
	prepareAgreement,
	prepareApplication,
	prepareOffsetProposal,
	prepareReversalProposal,
	writeAs,
} from "./debt-offsets";
import type { MemberActor } from "@/lib/types/actor";

/** Agree in each member's own transaction. The final signer applies the complete cycle. */
async function agree(
	db: D1Database,
	shareIds: string[],
	amountMinor: number,
	at: string,
	reverses?: string,
) {
	const id = crypto.randomUUID();
	const actors = (
		await db
			.prepare(
				`SELECT p.id AS participantId,p.user_id AS userId,p.household_id AS householdId
		FROM json_each(?) i JOIN expense_shares s ON s.id=i.value
		JOIN participants p ON p.id=s.participant_id ORDER BY i.key`,
			)
			.bind(JSON.stringify(shareIds))
			.all<MemberActor>()
	).results;
	const first = actors[0];
	const proposal = reverses
		? prepareReversalProposal(db, first, at, id, reverses)
		: prepareOffsetProposal(db, first, at, {
				id,
				amountMinor,
				shareIds,
				householdId: first.householdId,
			});
	for (const actor of actors) {
		const statements = actor === first ? proposal : [];
		statements.push(prepareAgreement(db, actor, at, id));
		if (actor === actors.at(-1)) statements.push(prepareApplication(db, actor, at, id));
		await writeAs(db, actor, at, statements);
	}
	return id;
}

export function applyTestOffset(
	db: D1Database,
	shareIds: string[],
	amountMinor: number,
	at: string,
) {
	return agree(db, shareIds, amountMinor, at);
}

export async function reverseTestOffset(db: D1Database, settlementId: string, at: string) {
	const lines = await db
		.prepare("SELECT share_id FROM settlement_lines WHERE settlement_id=? ORDER BY step")
		.bind(settlementId)
		.all<{ share_id: string }>();
	return agree(
		db,
		lines.results.map((l) => l.share_id),
		0,
		at,
		settlementId,
	);
}
