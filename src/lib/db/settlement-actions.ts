import "server-only";
import type { Result } from "ts-results";
import { z } from "zod";
import type { MemberActor } from "@/lib/types/actor";
import { createId } from "@/lib/util/ids";
import { getDatabase } from "./bindings";
import { expenseActorBatch, isExpenseActorForbidden } from "./expense-history";
import { activeParticipantIdSql } from "./membership-sql";
import { safeDbCall, type DbError } from "./safe-db-call";
import { getSettlementSimulation } from "./settlement-simulation";
import { findAgreement, openAgreementExpenses } from "./settlements";

const proposalFields = { token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), idempotencyKey: z.uuid() };
export const ProposalInput = z.discriminatedUnion("kind", [
	z.strictObject({ ...proposalFields, kind: z.literal("offset") }),
	z.strictObject({ ...proposalFields, kind: z.literal("redirect") }),
	z.strictObject({ ...proposalFields, kind: z.literal("reversal"), reversesId: z.string().min(1) }),
]);
export const DecisionInput = z.strictObject({
	decision: z.enum(["agree", "decline", "withdraw", "close"]),
});
type Proposal = z.infer<typeof ProposalInput>;
type Decision = z.infer<typeof DecisionInput>["decision"];
type Outcome =
	| { kind: "saved"; id: string; replayed: boolean }
	| { kind: "changed" | "not_found" | "forbidden" };
export type AgreementResult = Result<Outcome, DbError>;
const saved = (id: string, replayed = false): Outcome => ({ kind: "saved", id, replayed });
const changed = { kind: "changed" } as const;

function failure(error: unknown): Outcome {
	if (isExpenseActorForbidden(error)) return { kind: "forbidden" };
	if (
		/settlement_(changed|invalid|linked)|UNIQUE constraint failed: settlements\.reverses_id/.test(
			String(error),
		)
	)
		return changed;
	throw error;
}

/** Look up a retry before recomputing terms. The agreed debts might already be gone. */
async function replay(db: D1Database, actor: MemberActor, input: Proposal) {
	const found = await db
		.prepare(
			`SELECT id, CASE WHEN EXISTS (SELECT 1 FROM settlement_redirects d WHERE d.settlement_id=settlements.id)
				THEN 'redirect' ELSE kind END AS kind,reverses_id,request_hash FROM settlements
		WHERE household_id=?1 AND proposed_by=?2 AND idempotency_key=?3
		  AND proposed_by=(${activeParticipantIdSql("?1", "?4")})`,
		)
		.bind(actor.householdId, actor.participantId, input.idempotencyKey, actor.userId)
		.first<{ id: string; kind: string; reverses_id: string | null; request_hash: string }>();
	if (!found) return null;
	return found.kind === input.kind &&
		found.request_hash === input.token &&
		found.reverses_id === (input.kind === "reversal" ? input.reversesId : null)
		? saved(found.id, true)
		: changed;
}

/** Only accept a complete suggestion the caller saw. Never take amounts or parties from the client. */
export function proposeAgreement(
	actor: MemberActor,
	input: Proposal,
	db = getDatabase(),
): Promise<AgreementResult> {
	return safeDbCall<Outcome>(async () => {
		const previous = await replay(db, actor, input);
		if (previous) return previous;
		const id = createId();
		const at = new Date().toISOString();
		const participants = new Map<string, string | null>();
		const statements: D1PreparedStatement[] = [];
		let expenseIds: string[] = [];
		if (input.kind !== "reversal") {
			const current = (await getSettlementSimulation(actor, db)).unwrap();
			if (!current) return { kind: "forbidden" };
			const offers =
				input.kind === "offset"
					? current.plan?.offsets
					: current.plan?.transfers.flatMap((transfer) => transfer.paths);
			const path = offers?.find((p) => p.token === input.token);
			if (!path) return (await replay(db, actor, input)) ?? changed;
			for (const person of path.requiredAgreementParticipantIds)
				participants.set(person, current.memberSince.get(person)!);
			const shares = new Map(current.debts.map((d) => [d.shareId, d]));
			expenseIds = path.shareIds.map((key) => shares.get(key)!.expenseId);
			// The insert guards compare the reviewed share, expense version and parties again inside the batch.
			statements.push(
				db
					.prepare(
						`INSERT INTO settlement_lines
				(settlement_id,step,share_id,expense_id,expense_version,expense_name,expense_date,debtor_id,creditor_id,owed_minor,amount_minor)
				SELECT ?1, key+1, value->>'shareId', value->>'expenseId', value->>'expenseVersion', value->>'expenseName',
				       value->>'expenseDate',value->>'debtorId',value->>'creditorId',value->>'remainingMinor',?2
				FROM json_each(?3) ORDER BY key`,
					)
					.bind(id, path.amountMinor, JSON.stringify(path.shareIds.map((key) => shares.get(key)))),
			);
			if (input.kind === "redirect") {
				const recipient = shares.get(path.shareIds.at(-1)!)!.creditorId;
				statements.push(
					db
						.prepare(
							"INSERT INTO settlement_redirects(settlement_id, payer_id, recipient_id) VALUES (?,?,?)",
						)
						.bind(id, actor.participantId, recipient),
				);
			}
		} else {
			const original = (await findAgreement(actor, input.reversesId, db)).unwrap();
			if (!original) return { kind: "not_found" };
			if (original.reversalToken !== input.token)
				return (await replay(db, actor, input)) ?? changed;
			for (const person of original.participants)
				participants.set(person.participantId, person.joinedAt);
		}
		statements.unshift(
			db
				.prepare(
					`INSERT INTO settlements
			(id,household_id,kind,reverses_id,idempotency_key,request_hash,proposed_by,proposed_at)
			SELECT ?1,?2,?3,?4,?5,?6,?7,?8 WHERE NOT EXISTS (
				SELECT 1 FROM settlements WHERE household_id=?2 AND request_hash=?6
				AND applied_at IS NULL AND closed_at IS NULL)
			AND NOT EXISTS (SELECT 1 FROM (${openAgreementExpenses})
				WHERE householdId=?2 AND expenseId IN (
					SELECT value FROM json_each(?9)
					UNION ALL SELECT expense_id FROM settlement_lines WHERE settlement_id=?4))`,
				)
				.bind(
					id,
					actor.householdId,
					input.kind === "redirect" ? "offset" : input.kind,
					input.kind === "reversal" ? input.reversesId : null,
					input.idempotencyKey,
					input.token,
					actor.participantId,
					at,
					JSON.stringify(expenseIds),
				),
		);
		statements.push(
			db
				.prepare(
					`INSERT INTO settlement_participants(settlement_id,participant_id,joined_at)
			SELECT ?, value->>0, value->>1 FROM json_each(?)`,
				)
				.bind(id, JSON.stringify([...participants])),
			agree(db, id, actor, at),
		);
		// Proposing includes only the proposer's explicit acceptance. Every cycle has at least two people.
		try {
			await expenseActorBatch(db, actor.householdId, actor.userId, at, statements);
			return saved(id);
		} catch (error) {
			return (await replay(db, actor, input)) ?? failure(error);
		}
	});
}

function agree(db: D1Database, id: string, actor: MemberActor, at: string) {
	return db
		.prepare(
			`UPDATE settlement_participants SET agreed_at=?
		WHERE settlement_id=? AND participant_id=? AND agreed_at IS NULL`,
		)
		.bind(at, id, actor.participantId);
}

/** Decisions bind to an immutable agreement ID. A lost reply cannot apply a replacement. */
export function decideAgreement(
	actor: MemberActor,
	id: string,
	decision: Decision,
	db = getDatabase(),
): Promise<AgreementResult> {
	return safeDbCall<Outcome>(async () => {
		const read = async () => (await findAgreement(actor, id, db)).unwrap()?.agreement;
		const current = await read();
		if (!current) return { kind: "not_found" };
		const reason =
			decision === "withdraw" ? "withdrawn" : decision === "decline" ? "declined" : "outdated";
		const repeated = (a: typeof current) =>
			decision === "agree"
				? !!a.agreedAt
				: a.closedBy === actor.participantId && a.closeReason === reason;
		if (repeated(current)) return saved(id, true);
		// After unanimous consent only the payer can resolve an outstanding payment.
		if (current.kind === "offset" && current.approvedAt) return changed;
		if (current.appliedAt || current.closedAt) return changed;
		if (decision === "withdraw" && current.proposedBy !== actor.participantId)
			return { kind: "forbidden" };
		const at = new Date().toISOString();
		const statements =
			decision === "agree"
				? [
						agree(db, id, actor, at),
						db
							.prepare(
								`UPDATE settlements SET applied_at=?1, applied_by=?2
				WHERE id=?3 AND changes()=1
				AND NOT EXISTS (SELECT 1 FROM settlement_redirects WHERE settlement_id=?3)
				AND NOT EXISTS (
					SELECT 1 FROM settlement_participants WHERE settlement_id=?3 AND agreed_at IS NULL)`,
							)
							.bind(at, actor.participantId, id),
					]
				: [
						db
							.prepare(
								`UPDATE settlements SET closed_at=?, closed_by=?, close_reason=?
				WHERE id=? AND closed_at IS NULL AND applied_at IS NULL`,
							)
							.bind(at, actor.participantId, reason, id),
					];
		try {
			const [decisionResult] = await expenseActorBatch(
				db,
				actor.householdId,
				actor.userId,
				at,
				statements,
			);
			if (decisionResult.meta.changes) return saved(id);
		} catch (error) {
			return failure(error);
		}
		const latest = await read();
		return latest && repeated(latest) ? saved(id, true) : changed;
	});
}
