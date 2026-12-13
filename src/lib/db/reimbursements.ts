import "server-only";

import { expenseActorBatch, isExpenseActorForbidden } from "./expense-history";
import type { z } from "zod";
import { getDatabase } from "./bindings";
import { activeParticipantIdSql } from "./membership-sql";
import { HAS_FOREIGN_DEBT } from "./payment-currency";
import { safeDbCall } from "./safe-db-call";
import type { MemberActor } from "@/lib/types/actor";
import {
	type RecordReimbursementSchema,
	ReimbursementResultSchema,
	ExpenseReimbursementSchema,
} from "@/lib/types/reimbursement";
import type { PaymentProofStorageMetadata } from "@/lib/types/payment-proof";

export async function expenseReimbursements(database: D1Database, id: string) {
	const rows = await database
		.prepare(
			`SELECT r.id,r.created_at AS paidAt,r.debtor_id AS debtorId,r.creditor_id AS creditorId,
		a.reversed_at AS reversedAt,a.reversed_by_user_id AS reversedByUserId,a.amount_minor AS amountMinor,r.proof_key IS NOT NULL AS proofAttached FROM reimbursement_allocations a
		JOIN reimbursements r ON r.id=a.reimbursement_id WHERE a.expense_id=? ORDER BY r.created_at,r.id`,
		)
		.bind(id)
		.all();
	return rows.results.map((row) =>
		ExpenseReimbursementSchema.parse({ ...row, proofAttached: Boolean(row.proofAttached) }),
	);
}

export function findReimbursementProof(
	actor: MemberActor,
	expenseId: string,
	id: string,
	database = getDatabase(),
) {
	return safeDbCall(() =>
		database
			.prepare(
				`SELECT r.proof_key AS objectKey,r.proof_filename AS filename,r.proof_type AS contentType,r.proof_size AS sizeBytes
		FROM reimbursements r JOIN reimbursement_allocations a ON a.reimbursement_id=r.id JOIN expenses e ON e.id=a.expense_id
		WHERE e.household_id=?1 AND r.household_id=e.household_id AND e.id=?2 AND e.deleted_at IS NULL
		  AND r.id=?3 AND r.proof_key IS NOT NULL AND ?4 IN (r.debtor_id, r.creditor_id)
		  AND ?4 = (${activeParticipantIdSql("?1", "?5")})`,
			)
			.bind(actor.householdId, expenseId, id, actor.participantId, actor.userId)
			.first<PaymentProofStorageMetadata>(),
	);
}

/**
 * Replays a recorded payment for the same key. A key first used in another household is a
 * conflict, so retries never cross the household boundary or reveal another household's payment.
 */
export async function lookupReimbursement(
	householdId: string,
	userId: string,
	key: string,
	hash: string,
	database = getDatabase(),
) {
	const row = await database
		.prepare(
			`SELECT id,request_hash,household_id,amount_minor AS amountMinor,created_at AS paidAt,remaining_minor AS remainingMinor,proof_key IS NOT NULL AS proofAttached
			 FROM reimbursements WHERE user_id=?1 AND idempotency_key=?2
			   AND EXISTS (${activeParticipantIdSql("?3", "?1")})`,
		)
		.bind(userId, key, householdId)
		.first<{ id: string; household_id: string; request_hash: string; proofAttached: number }>();
	if (!row) return null;
	if (row.household_id !== householdId || row.request_hash !== hash) {
		return { kind: "conflict" } as const;
	}
	// Replaying confirms where the transfer went when it was recorded. Keep
	// reversed originals, but never count a subsequent use of the money twice.
	const lines = await database
		.prepare(
			`SELECT expense_id AS expenseId, share_id AS shareId, amount_minor AS amountMinor,
			        remaining_minor AS remainingMinor
			 FROM reimbursement_allocations
			 WHERE reimbursement_id=? AND applied_at IS NULL
			 ORDER BY rowid`,
		)
		.bind(row.id)
		.all();
	return {
		kind: "recorded",
		payment: ReimbursementResultSchema.parse({
			...row,
			proofAttached: Boolean(row.proofAttached),
			allocations: lines.results,
		}),
	} as const;
}

export async function recordReimbursement(
	input: z.infer<typeof RecordReimbursementSchema>,
	actor: { householdId: string; participantId: string; userId: string },
	hash: string,
	proof: PaymentProofStorageMetadata | null,
	database = getDatabase(),
) {
	const id = crypto.randomUUID(),
		timestamp = new Date().toISOString();
	const selection = input.expenseIds ? JSON.stringify(input.expenseIds) : null;
	const source = `FROM expense_shares s JOIN expenses e ON e.id=s.expense_id
		WHERE e.household_id=? AND e.deleted_at IS NULL AND s.participant_id=? AND s.paid_to_participant_id=? AND s.remaining_minor>0`;
	const scopedParticipants = [actor.householdId, actor.participantId, input.paidToParticipantId];
	const statements = [
		// Even a selected payment reports the pair's remaining debt. Gate the whole payment
		// before ranking any shares, including those outside the selection.
		database
			.prepare(
				`INSERT INTO reimbursements (household_id,debtor_id,creditor_id,id,user_id,idempotency_key,request_hash,amount_minor,created_at,proof_key,proof_filename,proof_type,proof_size)
			SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?
			WHERE NOT ${HAS_FOREIGN_DEBT} RETURNING id`,
			)
			.bind(
				...scopedParticipants,
				id,
				actor.userId,
				input.idempotencyKey,
				hash,
				input.amountMinor,
				timestamp,
				proof?.objectKey ?? null,
				proof?.filename ?? null,
				proof?.contentType ?? null,
				proof?.sizeBytes ?? null,
			),
		database
			.prepare(
				`WITH eligible AS (
			SELECT s.expense_id,s.id AS share_id,s.remaining_minor,e.expense_date,e.created_at,
				(SELECT key FROM json_each(?) WHERE value=e.id) AS selection_order
			${source} AND changes() = 1 AND (? IS NULL OR e.id IN (SELECT value FROM json_each(?)))
		), ranked AS (
			SELECT *,COALESCE(SUM(remaining_minor) OVER (ORDER BY selection_order,expense_date,created_at,expense_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS prior,
				COUNT(*) OVER () AS eligible_count FROM eligible
		)
		INSERT INTO reimbursement_allocations (reimbursement_id,expense_id,share_id,amount_minor,remaining_minor)
		SELECT ?,expense_id,share_id,MIN(remaining_minor,? - prior),remaining_minor-MIN(remaining_minor,? - prior)
		FROM ranked WHERE prior < ? AND (? IS NULL OR eligible_count=json_array_length(?))
		ORDER BY selection_order,expense_date,created_at,expense_id`,
			)
			.bind(
				selection,
				...scopedParticipants,
				selection,
				selection,
				id,
				input.amountMinor,
				input.amountMinor,
				input.amountMinor,
				selection,
				selection,
			),
		database
			.prepare(
				`UPDATE reimbursements SET applied_minor=(SELECT COALESCE(SUM(amount_minor),0) FROM reimbursement_allocations WHERE reimbursement_id=?) WHERE id=?`,
			)
			.bind(id, id),
		database
			.prepare(
				`UPDATE expense_shares AS s SET partial_paid_minor=s.partial_paid_minor+a.amount_minor,
			status=CASE WHEN a.remaining_minor=0 THEN 'paid' ELSE 'pending' END,paid_at=CASE WHEN a.remaining_minor=0 THEN ? END,
			marked_by_user_id=CASE WHEN a.remaining_minor=0 THEN ? END,updated_at=?,bulk_payment_id=NULL
			FROM reimbursement_allocations a WHERE a.reimbursement_id=? AND a.share_id=s.id`,
			)
			.bind(timestamp, actor.userId, timestamp, id),
		database
			.prepare(
				`UPDATE reimbursements SET remaining_minor=(SELECT COALESCE(SUM(s.remaining_minor),0) ${source}) WHERE id=?`,
			)
			.bind(...scopedParticipants, id),
	];
	let recorded: boolean;
	try {
		const [inserted] = await expenseActorBatch(
			database,
			actor.householdId,
			actor.userId,
			timestamp,
			statements,
		);
		recorded = inserted.results.length > 0;
	} catch (cause) {
		if (isExpenseActorForbidden(cause)) throw cause;
		const existing = await lookupReimbursement(
			actor.householdId,
			actor.userId,
			input.idempotencyKey,
			hash,
			database,
		);
		if (existing) return { ...existing, replayed: true };
		if (String(cause).includes("reimbursement_exact"))
			return { kind: "insufficient_balance" } as const;
		throw cause;
	}
	const saved = await lookupReimbursement(
		actor.householdId,
		actor.userId,
		input.idempotencyKey,
		hash,
		database,
	);
	if (!recorded)
		return saved ? { ...saved, replayed: true } : ({ kind: "unsupported_currency" } as const);
	if (!saved || saved.kind !== "recorded") throw new Error("No se pudo leer el pago registrado.");
	return { ...saved, replayed: false };
}
