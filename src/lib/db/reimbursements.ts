import "server-only";

import { expenseActorBatch, isExpenseActorForbidden } from "./expense-history";
import type { z } from "zod";
import { getDatabase } from "./bindings";
import { activeParticipantIdSql } from "./membership-sql";
import { HAS_FOREIGN_ALLOCATION, HAS_FOREIGN_DEBT } from "./payment-currency";
import { safeDbCall } from "./safe-db-call";
import { similarCandidatesSql, unappliedAmountSql, unappliedMoneySql } from "./transfer-warnings";
import { isRedirectReviewRequired } from "@/lib/const/redirect-review";
import type { MemberActor } from "@/lib/types/actor";
import {
	type RecordReimbursementSchema,
	ReimbursementResultSchema,
} from "@/lib/types/reimbursement";
import type { PaymentProofStorageMetadata } from "@/lib/types/payment-proof";
import type { TransferReview } from "@/lib/types/transfer";

/**
 * Every transfer applied to an expense, including amounts released since. A transfer that returned
 * to the expense after being released appears once for each time it was applied.
 */
export function expenseReimbursementsStatement(
	database: D1Database,
	householdId: string,
	id: string,
	viewerId: string | undefined,
	forCalculation: boolean,
) {
	return database
		.prepare(
			`SELECT r.id,r.created_at AS paidAt,r.paid_on AS paidOn,r.voided_at AS voidedAt,r.source,r.evidence,
		r.debtor_id AS debtorId,r.creditor_id AS creditorId,
		a.reversed_at AS reversedAt,a.reversed_by_user_id AS reversedByUserId,a.release_reason AS releaseReason,a.amount_minor AS amountMinor,
		EXISTS(SELECT 1 FROM reimbursement_proofs p WHERE p.reimbursement_id=r.id
			AND (p.expense_id IS NULL OR p.expense_id=a.expense_id)) AS proofAttached FROM reimbursement_allocations a
		JOIN reimbursements r ON r.id=a.reimbursement_id AND r.household_id=?
		WHERE a.expense_id=? AND (? OR ? IN (r.debtor_id,r.creditor_id) OR NOT EXISTS (
			SELECT 1 FROM settlement_redirects d WHERE d.reimbursement_id=r.id
			AND d.resolution IN ('applied','unapplied')
		)) ORDER BY r.created_at,r.id,a.id`,
		)
		.bind(householdId, id, Number(forCalculation), viewerId ?? null);
}

/** Private attachments for the two parties. Never put their metadata in the household share DTO. */
export function findAppliedTransferProofs(
	actor: MemberActor,
	expenseId: string,
	database = getDatabase(),
) {
	return safeDbCall(async () => {
		const proofs = await database
			.prepare(
				`SELECT DISTINCT a.share_id AS shareId, r.id AS transferId, p.id, p.filename
			 FROM reimbursement_allocations a
			 JOIN expenses e ON e.id = a.expense_id AND e.household_id = ?1 AND e.deleted_at IS NULL
			 JOIN reimbursements r ON r.id = a.reimbursement_id AND r.household_id = e.household_id
			 JOIN reimbursement_proofs p ON p.reimbursement_id = r.id AND p.expense_id IS NULL
			 WHERE a.expense_id = ?2 AND a.reversed_at IS NULL AND r.voided_at IS NULL
			   AND ?3 IN (r.debtor_id, r.creditor_id)
			   AND ?3 = (${activeParticipantIdSql("?1", "?4")})
			 ORDER BY p.id DESC`,
			)
			.bind(actor.householdId, expenseId, actor.participantId, actor.userId)
			.all<{ shareId: string; transferId: string; id: number; filename: string }>();
		return proofs.results;
	});
}

/** Only the two parties can read the transfer file. Share files stay with their own expense. */
export function findReimbursementProof(
	actor: MemberActor,
	expenseId: string,
	id: string,
	database = getDatabase(),
) {
	return safeDbCall(() =>
		database
			.prepare(
				`SELECT p.object_key AS objectKey,p.filename,p.content_type AS contentType,p.size_bytes AS sizeBytes
		FROM reimbursement_proofs p JOIN reimbursements r ON r.id=p.reimbursement_id
		WHERE r.household_id=?1 AND r.id=?3
		  AND ?4 = (${activeParticipantIdSql("?1", "?5")})
		  AND (p.expense_id = ?2 OR (p.expense_id IS NULL AND ?4 IN (r.debtor_id, r.creditor_id)))
		  AND EXISTS (
		    SELECT 1 FROM reimbursement_allocations a JOIN expenses e ON e.id=a.expense_id
		    WHERE a.reimbursement_id=r.id AND e.id=?2 AND e.household_id=?1 AND e.deleted_at IS NULL)
		ORDER BY p.expense_id IS NULL DESC,p.id DESC LIMIT 1`,
			)
			.bind(actor.householdId, expenseId, id, actor.participantId, actor.userId)
			.first<PaymentProofStorageMetadata>(),
	);
}

/** The expense's proofs that no share shows anymore, newest first. Their files are kept. */
export function previousPaymentProofsStatement(
	database: D1Database,
	householdId: string,
	expenseId: string,
	viewerId?: string,
) {
	return database
		.prepare(
			`SELECT p.id, p.share_id AS shareId,
				CASE WHEN NOT EXISTS (
					SELECT 1 FROM settlement_redirects d WHERE d.reimbursement_id=p.reimbursement_id
					  AND d.resolution IN ('applied','unapplied') AND ?1 IS NOT d.payer_id AND ?1 IS NOT d.recipient_id
				) THEN p.reimbursement_id END AS reimbursementId, p.filename,
			        p.content_type AS contentType, p.size_bytes AS sizeBytes,
			        p.uploaded_at AS uploadedAt, p.uploaded_by_user_id AS uploadedByUserId,
			        member.name AS uploadedByName
			 FROM reimbursement_proofs p
			 JOIN expenses e ON e.id = p.expense_id AND e.household_id = ?
			 LEFT JOIN participants member
			   ON member.household_id = e.household_id AND member.user_id = p.uploaded_by_user_id
			 WHERE p.expense_id = ? AND NOT EXISTS (
			   SELECT 1 FROM expense_share_payment_proofs shown
			   WHERE shown.share_id = p.share_id AND shown.object_key = p.object_key
			 )
			 ORDER BY p.id DESC`,
		)
		.bind(viewerId ?? null, householdId, expenseId);
}

/** Finds any proof ever attached to the expense, whether or not a share still shows it. */
export function findExpensePaymentProof(
	actor: MemberActor,
	expenseId: string,
	proofId: number,
	database = getDatabase(),
) {
	return safeDbCall(() =>
		database
			.prepare(
				`SELECT p.object_key AS objectKey, p.filename, p.content_type AS contentType,
				        p.size_bytes AS sizeBytes
				 FROM reimbursement_proofs p JOIN expenses e ON e.id = p.expense_id
				 WHERE p.id = ?1 AND e.id = ?2 AND e.household_id = ?3 AND e.deleted_at IS NULL
				   AND ?4 = (${activeParticipantIdSql("?3", "?5")})`,
			)
			.bind(proofId, expenseId, actor.householdId, actor.participantId, actor.userId)
			.first<PaymentProofStorageMetadata>(),
	);
}

/**
 * Check the recipient and the money already sent before acquiring any proof. Former members
 * can still be owed money. The write rechecks the currency and unused amount in its transaction.
 */
export function findReimbursementTarget(
	actor: MemberActor,
	creditorId: string,
	database = getDatabase(),
) {
	return safeDbCall(() =>
		database
			.prepare(
				`SELECT ${HAS_FOREIGN_DEBT} AS unsupported,
				    ${unappliedAmountSql("?1", "?2", "?3")} AS unappliedMinor
				 FROM participants WHERE household_id = ?1 AND id = ?3
				   AND ?2 = (${activeParticipantIdSql("?1", "?4")})`,
			)
			.bind(actor.householdId, actor.participantId, creditorId, actor.userId)
			.first<{ unsupported: number; unappliedMinor: number }>(),
	);
}

/**
 * Replays a recorded payment for the same key, with the amounts it was first applied to even if
 * they were released or voided since. A key first used in another household is a conflict, so
 * retries never cross the household boundary or reveal another household's payment.
 *
 * One statement reads the totals and the lines, so a release between two reads cannot mix them.
 */
export async function lookupReimbursement(
	householdId: string,
	userId: string,
	request: Pick<z.infer<typeof RecordReimbursementSchema>, "idempotencyKey" | "paidOn">,
	hash: string,
	database = getDatabase(),
) {
	const row = await database
		.prepare(
			`SELECT id,request_hash,household_id,amount_minor AS amountMinor,created_at AS paidAt,paid_on AS paidOn,voided_at AS voidedAt,remaining_minor AS remainingMinor,proof_key IS NOT NULL AS proofAttached,
			 ${HAS_FOREIGN_ALLOCATION} AS unsupportedCurrency,
			 t.applied_minor AS appliedMinor,t.held_minor AS heldMinor,t.unapplied_minor AS unappliedMinor,
			 (SELECT json_group_array(json_object('expenseId',a.expense_id,'shareId',a.share_id,'amountMinor',a.amount_minor,'remainingMinor',a.remaining_minor,'releasedAt',a.reversed_at))
			  FROM (SELECT * FROM reimbursement_allocations WHERE reimbursement_id=r.id AND applied_at IS NULL ORDER BY id) a) AS allocations
			 FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id=r.id
			 WHERE r.user_id=?1 AND r.idempotency_key=?2
			   AND EXISTS (${activeParticipantIdSql("?3", "?1")})`,
		)
		.bind(userId, request.idempotencyKey, householdId)
		.first<{
			allocations: string;
			household_id: string;
			paidOn: string | null;
			proofAttached: number;
			unsupportedCurrency: number;
			request_hash: string;
		}>();
	if (!row) return null;
	// Keep the MCP hash readable by the previous Worker. Only this Worker understands paid_on.
	if (
		row.household_id !== householdId ||
		row.request_hash !== hash ||
		row.paidOn !== (request.paidOn ?? null)
	) {
		return { kind: "conflict" } as const;
	}
	return {
		kind: "recorded",
		payment: ReimbursementResultSchema.parse({
			...row,
			proofAttached: Boolean(row.proofAttached),
			unsupportedCurrency: row.unsupportedCurrency ? true : undefined,
			allocations: JSON.parse(row.allocations),
		}),
	} as const;
}

/**
 * Records an exact transfer, or nothing if the eligible expenses cannot take all of it. With
 * `reviewed`, the balances, warnings and ordered allocation must all still match the web review.
 */
export async function recordReimbursement(
	input: z.infer<typeof RecordReimbursementSchema>,
	actor: { householdId: string; participantId: string; userId: string },
	hash: string,
	proof: PaymentProofStorageMetadata | null,
	database = getDatabase(),
	reviewed: { id: string; review: TransferReview; candidateIds: string[] } | null = null,
) {
	const id = reviewed?.id ?? crypto.randomUUID(),
		timestamp = new Date().toISOString();
	const selection = input.expenseIds ? JSON.stringify(input.expenseIds) : null;
	const source = `FROM expense_shares s JOIN expenses e ON e.id=s.expense_id
		WHERE e.household_id=? AND e.deleted_at IS NULL AND s.participant_id=? AND s.paid_to_participant_id=? AND s.remaining_minor>0`;
	const scopedParticipants = [actor.householdId, actor.participantId, input.paidToParticipantId];
	const balance = (debtor: string, creditor: string) => `(
		SELECT COALESCE(SUM(s.remaining_minor),0) FROM expense_shares s JOIN expenses e ON e.id=s.expense_id
		WHERE e.household_id=?1 AND e.deleted_at IS NULL AND s.participant_id=${debtor}
		  AND s.paid_to_participant_id=${creditor} AND s.status='pending' AND s.remaining_minor>0
	)`;
	// Use the same candidates as the Santiago date filter, even if a proof upload took time.
	// An unexpected change returns a fresh review before any money is recorded.
	const guard = reviewed
		? `AND ${balance("?2", "?3")} = ?15 AND ${balance("?3", "?2")} = ?16
		AND ${unappliedMoneySql("?1", "?2", "?3")} IS ?17
		AND (SELECT json_group_array(id) FROM (${similarCandidatesSql("?8", "?14")})) = ?18`
		: `AND ${unappliedAmountSql("?1", "?2", "?3")} = ?15`;
	const statements = [
		// Even a selected payment reports the pair's remaining debt. Gate the whole payment
		// before ranking any shares, including those outside the selection.
		database
			.prepare(
				`INSERT INTO reimbursements (household_id,debtor_id,creditor_id,id,user_id,idempotency_key,request_hash,amount_minor,created_at,proof_key,proof_filename,proof_type,proof_size,paid_on)
			SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?
			WHERE NOT ${HAS_FOREIGN_DEBT} ${guard} RETURNING id`,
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
				input.paidOn ?? null,
				...(reviewed
					? [
							reviewed.review.remainingDebtMinor + input.amountMinor,
							reviewed.review.amountDueToMeMinor,
							reviewed.review.unapplied && JSON.stringify(reviewed.review.unapplied),
							JSON.stringify(reviewed.candidateIds),
						]
					: [input.confirmedUnappliedMinor ?? 0]),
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
				// An amount other than the transfer's breaks reimbursement_exact and aborts the batch.
				`WITH applied AS (
			SELECT a.share_id,e.version,a.amount_minor,a.remaining_minor,ROW_NUMBER() OVER (ORDER BY a.id) - 1
			FROM reimbursement_allocations a JOIN expenses e ON e.id=a.expense_id WHERE a.reimbursement_id=?1
		), reviewed AS (
			SELECT json_extract(value,'$.shareId'),json_extract(value,'$.expenseVersion'),
				json_extract(value,'$.amountMinor'),json_extract(value,'$.remainingMinor'),key FROM json_each(?2)
		)
		UPDATE reimbursements SET applied_minor=CASE
			WHEN ?2 IS NULL OR NOT EXISTS (SELECT * FROM applied EXCEPT SELECT * FROM reviewed)
			THEN (SELECT COALESCE(SUM(amount_minor),0) FROM applied) ELSE -1 END WHERE id=?1`,
			)
			.bind(id, reviewed && JSON.stringify(reviewed.review.lines)),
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
			input,
			hash,
			database,
		);
		if (existing) return { ...existing, replayed: true };
		if (isRedirectReviewRequired(cause)) return { kind: "redirect_review_required" } as const;
		if (String(cause).includes("reimbursement_exact"))
			return { kind: "insufficient_balance" } as const;
		throw cause;
	}
	const saved = await lookupReimbursement(actor.householdId, actor.userId, input, hash, database);
	if (!recorded) {
		if (saved) return { ...saved, replayed: true };
		// Like a mismatch in the ordered lines, a failed review needs the current balance.
		if (reviewed) return { kind: "insufficient_balance" } as const;
		// The insert already refused the payment. Explain which condition needs attention now.
		const foreign = await database
			.prepare(`SELECT ${HAS_FOREIGN_DEBT} AS blocked`)
			.bind(...scopedParticipants)
			.first<number>("blocked");
		return foreign
			? ({ kind: "unsupported_currency" } as const)
			: ({ kind: "confirmation_required" } as const);
	}
	if (!saved || saved.kind !== "recorded") throw new Error("No se pudo leer el pago registrado.");
	return { ...saved, replayed: false };
}
