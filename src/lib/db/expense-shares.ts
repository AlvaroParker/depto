import "server-only";

import { expenseActorBatch } from "./expense-history";
import { activeParticipantIdSql } from "./membership-sql";
import { paymentEffect, paymentStateSql, shareSettlementSql } from "./payment-review";
import { applyPaymentCredit } from "./payment-credit";

import { Ok, type Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { matchesPaymentReview } from "@/lib/const/payment-proofs";
import { isRedirectReviewRequired } from "@/lib/const/redirect-review";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { MemberActor } from "@/lib/types/actor";
import type { ExpenseShare, ExpenseSplitMode, ShareStatus } from "@/lib/types/expense";
import type { PaymentProofStorageMetadata, StoredPaymentProof } from "@/lib/types/payment-proof";

interface ShareRow {
	settled_minor: number;
	payment_state: string;
	reimbursed_minor: number;
	remaining_minor: number;
	expense_amount_minor: number;
	expense_currency: string;
	expense_id: string;
	expense_payer_id: string;
	expense_split_mode: ExpenseSplitMode;
	id: string;
	marked_by_user_id: string | null;
	paid_at: string | null;
	paid_to_participant_id: string | null;
	participant_id: string;
	participant_name: string;
	participant_slug: string;
	participant_sort_order: number;
	proof_content_type: StoredPaymentProof["contentType"] | null;
	proof_filename: string | null;
	proof_object_key: string | null;
	proof_size_bytes: number | null;
	proof_uploaded_at: string | null;
	proof_uploaded_by_user_id: string | null;
	share_amount_minor: number;
	status: ShareStatus;
}

/** A household member changing their own share. Roles never extend this to other people. */
export interface ShareMutationActor {
	id: string;
	participantId: string;
}

type ShareMutationDenial =
	| { kind: "settlement_linked" }
	| { kind: "not_found" }
	| { kind: "payer_immutable" }
	| { kind: "zero_amount" }
	| { kind: "unsupported_currency" }
	| { kind: "forbidden" };

export type ShareMutation =
	| { kind: "updated"; share: ExpenseShare }
	| { kind: "redirect_review_required" }
	/** The share no longer owes what was reviewed, for example because it was reopened. */
	| { kind: "changed" }
	| ShareMutationDenial;

/** Both a status change and adding a proof can create a new payment in the ledger. */
async function writeSharePayment(
	operation: () => Promise<ShareMutation>,
): Promise<Result<ShareMutation, DbError>> {
	const result = await safeDbCall(operation);
	return result.err && isRedirectReviewRequired(result.val.cause)
		? Ok({ kind: "redirect_review_required" })
		: result;
}

/** Server-side snapshot taken before reading the file. The R2 key stays on the server. */
export interface PaymentProofTarget {
	paymentState: string;
	share: ExpenseShare;
	payerId: string;
	proofKey: string | null;
}

export type ShareMutationAccess =
	{ kind: "allowed"; target: PaymentProofTarget } | ShareMutationDenial;

export type OpenShareAmountMutation =
	| { kind: "updated"; shares: ExpenseShare[] }
	| { kind: "not_found" }
	| { kind: "not_open" }
	| { kind: "payer_immutable" }
	| { kind: "paid_locked" }
	| { kind: "settlement_linked" }
	| { kind: "amount_exceeds_total" }
	| { kind: "unsupported_currency" }
	| { kind: "forbidden" };

function shareSelect(viewer: "shared" | "owner") {
	return `
	SELECT s.id, s.expense_id, s.share_amount_minor,s.reimbursed_minor,s.remaining_minor, s.status, s.paid_to_participant_id,
	       ${shareSettlementSql} AS settled_minor,
	       ${paymentStateSql("s", viewer)} AS payment_state,
	       s.paid_at, s.marked_by_user_id, p.id AS participant_id,
	       p.name AS participant_name, p.slug AS participant_slug,
	       p.sort_order AS participant_sort_order,
	       proof.object_key AS proof_object_key, proof.filename AS proof_filename,
	       proof.content_type AS proof_content_type, proof.size_bytes AS proof_size_bytes,
	       proof.uploaded_by_user_id AS proof_uploaded_by_user_id,
	       proof.uploaded_at AS proof_uploaded_at,
	       e.amount_minor AS expense_amount_minor,
	       e.currency AS expense_currency,
	       e.paid_by_participant_id AS expense_payer_id,
	       e.split_mode AS expense_split_mode
	FROM expense_shares s
	JOIN expenses e ON e.id = s.expense_id AND e.deleted_at IS NULL AND e.household_id = ?
	JOIN participants p ON p.id = s.participant_id
	LEFT JOIN expense_share_payment_proofs proof ON proof.share_id = s.id`;
}

const SHARE_SELECT = shareSelect("owner");

async function readShare(
	database: D1Database,
	householdId: string,
	id: string,
): Promise<ShareRow | null> {
	return database.prepare(`${SHARE_SELECT} WHERE s.id = ?`).bind(householdId, id).first<ShareRow>();
}

async function readExpenseShares(
	database: D1Database,
	householdId: string,
	expenseId: string,
): Promise<ShareRow[]> {
	const result = await database
		.prepare(`${shareSelect("shared")} WHERE s.expense_id = ? ORDER BY p.sort_order ASC`)
		.bind(householdId, expenseId)
		.all<ShareRow>();
	return result.results;
}

function mapStoredProof(row: ShareRow): StoredPaymentProof | null {
	if (
		!row.proof_object_key ||
		!row.proof_filename ||
		!row.proof_content_type ||
		!row.proof_size_bytes ||
		!row.proof_uploaded_at ||
		!row.proof_uploaded_by_user_id
	) {
		return null;
	}
	return {
		contentType: row.proof_content_type,
		filename: row.proof_filename,
		objectKey: row.proof_object_key,
		sizeBytes: row.proof_size_bytes,
		uploadedAt: row.proof_uploaded_at,
		uploadedByUserId: row.proof_uploaded_by_user_id,
	};
}

function mapShare(row: ShareRow): ExpenseShare {
	const proof = mapStoredProof(row);
	return {
		...(row.settled_minor && { settledMinor: row.settled_minor }),
		paymentEffect: paymentEffect(row),
		id: row.id,
		markedByUserId: row.marked_by_user_id,
		paidAt: row.paid_at,
		paidToParticipantId: row.paid_to_participant_id,
		participant: {
			id: row.participant_id,
			name: row.participant_name,
			slug: row.participant_slug,
			sortOrder: row.participant_sort_order,
		},
		paymentProof: proof
			? {
					contentType: proof.contentType,
					filename: proof.filename,
					sizeBytes: proof.sizeBytes,
					uploadedAt: proof.uploadedAt,
					uploadedByUserId: proof.uploadedByUserId,
				}
			: null,
		shareAmountMinor: row.share_amount_minor,
		reimbursedMinor: row.reimbursed_minor,
		remainingMinor: row.remaining_minor,
		status: row.status,
	};
}

function canMutateShare(row: ShareRow, actor: ShareMutationActor): boolean {
	return actor.participantId === row.participant_id;
}

function accessFor(row: ShareRow | null, actor: ShareMutationActor): ShareMutationAccess {
	if (!row) return { kind: "not_found" };
	if (row.status === "settled") return { kind: "payer_immutable" };
	if (!canMutateShare(row, actor)) return { kind: "forbidden" };
	if (row.expense_currency !== "CLP") return { kind: "unsupported_currency" };
	if (row.share_amount_minor === 0) return { kind: "zero_amount" };
	if (row.settled_minor === row.share_amount_minor) return { kind: "settlement_linked" };
	return {
		kind: "allowed",
		target: {
			share: mapShare(row),
			paymentState: row.payment_state,
			payerId: row.expense_payer_id,
			proofKey: row.proof_object_key,
		},
	};
}

/**
 * Repeats the access check inside the write, because the share or its expense may change after it
 * was read. Binds the share, its participant, and the household.
 */
const OWN_LIVE_SHARE = `id = ? AND participant_id = ? AND share_amount_minor > 0
	AND EXISTS (
	  SELECT 1 FROM expenses e
	  WHERE e.id = expense_shares.expense_id AND e.household_id = ? AND e.deleted_at IS NULL
	    AND e.currency = 'CLP'
	)`;

// Both a status change and a proof upload must still refer to the same obligation.
const REVIEWED_SHARE = `${OWN_LIVE_SHARE} AND paid_to_participant_id = ?
	AND status = ? AND status != 'settled'
	AND share_amount_minor = ? AND remaining_minor = ? AND paid_at IS ?
	AND ${paymentStateSql("expense_shares", "owner")} = ?
	AND (SELECT object_key FROM expense_share_payment_proofs
	     WHERE share_id = expense_shares.id) IS ?`;

function reviewedShareParams(
	householdId: string,
	actor: ShareMutationActor,
	{ share, payerId, proofKey, paymentState }: PaymentProofTarget,
) {
	return [
		share.id,
		actor.participantId,
		householdId,
		payerId,
		share.status,
		share.shareAmountMinor,
		share.remainingMinor,
		share.paidAt,
		paymentState,
		proofKey,
	];
}

export async function authorizeSharePaymentProofUpload(
	householdId: string,
	reference: string | { expenseId: string },
	actor: ShareMutationActor,
	database: D1Database = getDatabase(),
): Promise<Result<ShareMutationAccess, DbError>> {
	return safeDbCall(async () => {
		const row =
			typeof reference === "string"
				? await readShare(database, householdId, reference)
				: await readActorShare(database, householdId, reference.expenseId, actor.participantId);
		return accessFor(row, actor);
	});
}

export async function findSharePaymentProof(
	actor: MemberActor,
	id: string,
	database: D1Database = getDatabase(),
): Promise<Result<PaymentProofStorageMetadata | null, DbError>> {
	return safeDbCall(() =>
		database
			.prepare(
				`SELECT p.object_key AS objectKey, p.filename, p.content_type AS contentType, p.size_bytes AS sizeBytes
				 FROM expense_share_payment_proofs p JOIN expense_shares s ON s.id = p.share_id
				 JOIN expenses e ON e.id = s.expense_id
				 WHERE s.id = ?1 AND e.household_id = ?2 AND e.deleted_at IS NULL
				   AND ?3 = (${activeParticipantIdSql("?2", "?4")})`,
			)
			.bind(id, actor.householdId, actor.participantId, actor.userId)
			.first<PaymentProofStorageMetadata>(),
	);
}

export async function countPaymentProofObjectReferences(
	objectKey: string,
	database: D1Database = getDatabase(),
): Promise<Result<number, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			// Triggers copy every proof here and nothing removes it, so this covers replaced files too.
			.prepare("SELECT COUNT(*) AS total FROM reimbursement_proofs WHERE object_key = ?")
			.bind(objectKey)
			.first<{ total: number }>();
		return row?.total ?? 0;
	});
}

function readActorShare(
	database: D1Database,
	householdId: string,
	expenseId: string,
	participantId: string,
) {
	return database
		.prepare(`${SHARE_SELECT} WHERE s.expense_id = ? AND s.participant_id = ?`)
		.bind(householdId, expenseId, participantId)
		.first<ShareRow>();
}

export async function findShareByExpenseAndParticipant(
	householdId: string,
	expenseId: string,
	participantId: string,
	database: D1Database = getDatabase(),
): Promise<Result<ExpenseShare | null, DbError>> {
	return safeDbCall(async () => {
		const row = await readActorShare(database, householdId, expenseId, participantId);
		return row ? mapShare(row) : null;
	});
}

/**
 * An expense-only confirmation could refer to a previous share, even if that share was never
 * paid and the creditor is unchanged. Allocations can predate the expense history.
 */
export async function needsShareIdentity(
	householdId: string,
	expenseId: string,
	participantId: string,
	creditorId: string,
	shareId: string,
	database: D1Database = getDatabase(),
): Promise<Result<boolean, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`SELECT 1 WHERE EXISTS (
				   SELECT 1 FROM expense_history h JOIN expenses e ON e.id = h.expense_id
				   WHERE e.household_id = ?1 AND h.expense_id = ?2
				     AND h.action IN ('participant_removed', 'share_updated')
				     AND json_extract(h.before_json, '$.participantId') = ?3
				     AND (json_extract(h.before_json, '$.paidToParticipantId') <> ?4
				          OR json_extract(h.before_json, '$.shareId') <> ?5)
				 ) OR EXISTS (
				   SELECT 1 FROM reimbursement_allocations a JOIN reimbursements r ON r.id = a.reimbursement_id
				   WHERE r.household_id = ?1 AND a.expense_id = ?2 AND r.debtor_id = ?3 AND a.share_id <> ?5
				 )`,
			)
			.bind(householdId, expenseId, participantId, creditorId, shareId)
			.first();
		return row !== null;
	});
}

/**
 * Marks the actor's own share as paid or pending. Triggers keep the transfer ledger in step: paying
 * records a transfer, and reopening releases it without claiming that it never happened.
 *
 * `expectedRemainingMinor` is the amount the person reviewed. A payment is recorded only while the
 * share still owes exactly that, and only a share reviewed as paid, owing zero, is reopened.
 */
export async function updateShareStatus(
	householdId: string,
	id: string,
	status: "pending" | "paid",
	actor: ShareMutationActor,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
	expectedRemainingMinor?: number,
	review?: string,
): Promise<Result<ShareMutation, DbError>> {
	return writeSharePayment(async () => {
		const existing = await readShare(database, householdId, id);
		const access = accessFor(existing, actor);
		if (access.kind !== "allowed") return access;
		if (!existing) throw new Error("Allowed share access requires an existing share.");
		if (existing.status === status) return { kind: "updated", share: mapShare(existing) };
		const { share } = access.target;
		if (!matchesPaymentReview(share, review, expectedRemainingMinor)) return { kind: "changed" };
		const reviewed = reviewedShareParams(householdId, actor, access.target);
		const timestamp = now.toISOString();
		const ownShare = [id, actor.participantId, householdId];
		const statements =
			status === "paid"
				? [
						database
							.prepare(
								`UPDATE expense_shares
								 SET status = 'paid', paid_at = ?, marked_by_user_id = ?, updated_at = ?,
								     bulk_payment_id = NULL
								 WHERE ${REVIEWED_SHARE}`,
							)
							.bind(timestamp, actor.id, timestamp, ...reviewed),
					]
				: [
						// Reopening releases allocations and detaches the proof before it can change
						// status. Abort the entire batch on a stale review using the expense version
						// constraint, as for an expense correction. A match updates no expense.
						database
							.prepare(
								`UPDATE expenses SET version = 0
								 WHERE id = ? AND household_id = ? AND deleted_at IS NULL AND currency = 'CLP'
								   AND NOT EXISTS (SELECT 1 FROM expense_shares WHERE ${REVIEWED_SHARE})`,
							)
							.bind(existing.expense_id, householdId, ...reviewed),
						// Reopen the cash that completed the share. Keep any offset and, when
						// a mark completed a partial balance, the transfers before that mark.
						database
							.prepare(
								`UPDATE reimbursement_allocations
								 SET reversed_at = ?, reversed_by_user_id = ?, release_reason = 'reopened'
								 WHERE reversed_at IS NULL AND share_id IN (
								   SELECT id FROM expense_shares
								   WHERE ${OWN_LIVE_SHARE} AND status = 'paid'
								     AND partial_paid_minor = share_amount_minor
								 )`,
							)
							.bind(timestamp, actor.id, ...ownShare),
						// The file itself stays in the expense's proof history.
						database
							.prepare(
								`DELETE FROM expense_share_payment_proofs
								 WHERE share_id IN (SELECT id FROM expense_shares WHERE ${OWN_LIVE_SHARE})`,
							)
							.bind(...ownShare),
						database
							.prepare(
								`UPDATE expense_shares
								 SET partial_paid_minor = CASE WHEN partial_paid_minor = share_amount_minor
								       THEN COALESCE((SELECT settled_minor FROM expense_share_settlements
								                       WHERE share_id=expense_shares.id),0) ELSE partial_paid_minor END,
								     status = 'pending', paid_at = NULL, marked_by_user_id = NULL, updated_at = ?,
								     bulk_payment_id = NULL
								 WHERE ${OWN_LIVE_SHARE} AND status = 'paid'`,
							)
							.bind(timestamp, ...ownShare),
					];
		const result = await expenseActorBatch<ShareRow>(database, householdId, actor.id, timestamp, [
			...statements,
			database.prepare(`${SHARE_SELECT} WHERE s.id = ?`).bind(householdId, id),
		]).catch((cause: unknown) => {
			if (String(cause).includes("valid_expense_version")) return null;
			throw cause;
		});
		if (!result) return { kind: "changed" };
		const updated = result.at(-1)?.results[0];
		if (!updated) return { kind: "not_found" };
		if (updated.expense_currency !== "CLP") return { kind: "unsupported_currency" };
		if (updated.status !== status) return { kind: "changed" };
		return { kind: "updated", share: mapShare(updated) };
	});
}

export async function updateOpenShareAmount(
	householdId: string,
	id: string,
	shareAmountMinor: number,
	actor: ShareMutationActor,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<OpenShareAmountMutation, DbError>> {
	return safeDbCall(async () => {
		const existing = await readShare(database, householdId, id);
		if (!existing) return { kind: "not_found" };
		if (existing.expense_split_mode !== "open") return { kind: "not_open" };
		if (existing.participant_id === existing.expense_payer_id) return { kind: "payer_immutable" };
		if (!canMutateShare(existing, actor)) return { kind: "forbidden" };
		if (existing.expense_currency !== "CLP") return { kind: "unsupported_currency" };
		if (existing.settled_minor > 0) return { kind: "settlement_linked" };
		if (existing.reimbursed_minor > 0) return { kind: "paid_locked" };
		if (!Number.isSafeInteger(shareAmountMinor) || shareAmountMinor < 0) {
			throw new Error("Open share amounts must be non-negative safe integers.");
		}

		const shares = await readExpenseShares(database, householdId, existing.expense_id);
		if (!shares.some((share) => share.id === id)) return { kind: "not_found" };
		const payerShares = shares.filter(
			(share) => share.participant_id === existing.expense_payer_id,
		);
		if (payerShares.length !== 1 || payerShares[0]?.status !== "settled") {
			throw new Error("Open expenses require exactly one settled payer share.");
		}
		const otherNonPayerTotal = shares.reduce(
			(sum, share) =>
				share.participant_id !== existing.expense_payer_id && share.id !== id
					? sum + share.share_amount_minor
					: sum,
			0,
		);
		if (shareAmountMinor > existing.expense_amount_minor - otherNonPayerTotal) {
			return { kind: "amount_exceeds_total" };
		}

		const timestamp = now.toISOString();
		// An admin edit can replace the shares between reads and this batch. Each changes()
		// depends on the preceding update, so a stale debtor edit cannot touch the former payer.
		const writes = await expenseActorBatch(database, householdId, actor.id, timestamp, [
			database
				.prepare(
					`UPDATE expense_shares
					 SET share_amount_minor = ?, updated_at = ?
					 WHERE id = ? AND status = 'pending' AND partial_paid_minor=0
					   AND EXISTS (
					     SELECT 1 FROM expenses e
					     WHERE e.id = expense_shares.expense_id
					       AND e.paid_by_participant_id = ?
					       AND e.deleted_at IS NULL AND e.split_mode = 'open' AND e.currency = 'CLP'
					   )
					   AND ? <= (
					     SELECT e.amount_minor - COALESCE(SUM(other.share_amount_minor), 0)
					     FROM expenses e
					     LEFT JOIN expense_shares other
					       ON other.expense_id = e.id
					      AND other.participant_id != e.paid_by_participant_id
					      AND other.id != expense_shares.id
					     WHERE e.id = expense_shares.expense_id
					   )`,
				)
				.bind(shareAmountMinor, timestamp, id, existing.expense_payer_id, shareAmountMinor),
			database
				.prepare(
					`UPDATE expense_shares
					 SET share_amount_minor = (
					       SELECT e.amount_minor - COALESCE(SUM(other.share_amount_minor), 0)
					       FROM expenses e
					       LEFT JOIN expense_shares other
					         ON other.expense_id = e.id
					        AND other.participant_id != e.paid_by_participant_id
					       WHERE e.id = expense_shares.expense_id
					     ),
					     updated_at = ?
					 WHERE changes() = 1 AND expense_id = ? AND participant_id = ? AND status = 'settled'`,
				)
				.bind(timestamp, existing.expense_id, existing.expense_payer_id),
			database
				.prepare("UPDATE expenses SET updated_at = ? WHERE id = ? AND changes() = 1")
				.bind(timestamp, existing.expense_id),
			...applyPaymentCredit(database, existing.expense_id, timestamp, actor.id, {
				kind: "open",
				shareId: id,
				increase: Math.max(0, shareAmountMinor - existing.share_amount_minor),
			}),
		]);

		const updated = await readShare(database, householdId, id);
		if (!updated) return { kind: "not_found" };
		if (updated.expense_currency !== "CLP") return { kind: "unsupported_currency" };
		if (updated.expense_split_mode !== "open") return { kind: "not_open" };
		if (!writes[0].meta.changes && updated.settled_minor > 0) return { kind: "settlement_linked" };
		if (!writes[0].meta.changes && updated.reimbursed_minor > 0) return { kind: "paid_locked" };
		if (updated.share_amount_minor !== shareAmountMinor) return { kind: "amount_exceeds_total" };
		return {
			kind: "updated",
			shares: (await readExpenseShares(database, householdId, existing.expense_id)).map(mapShare),
		};
	});
}

/**
 * Attaches a proof to the actor's own share, marking it paid if it is pending.
 *
 * `expectedRemainingMinor` is what the share owed when the upload started: zero if it was already
 * paid. Nothing is written if it owes anything else now. Reopened or recalculated, attaching would
 * record a payment nobody confirmed. Paid meanwhile, the file would back someone else's transfer.
 */
export async function attachSharePaymentProof(
	householdId: string,
	reviewed: string | PaymentProofTarget,
	metadata: PaymentProofStorageMetadata,
	actor: ShareMutationActor,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
	expectedRemainingMinor?: number,
): Promise<Result<ShareMutation, DbError>> {
	return writeSharePayment(async () => {
		const access =
			typeof reviewed === "string"
				? accessFor(await readShare(database, householdId, reviewed), actor)
				: { kind: "allowed" as const, target: reviewed };
		if (access.kind !== "allowed") return access;
		const { share } = access.target;
		const { id } = share;
		if (expectedRemainingMinor !== undefined && expectedRemainingMinor !== share.remainingMinor)
			return { kind: "changed" };
		const timestamp = now.toISOString();
		// A correction may have replaced the share. A partial payment or another
		// proof can also change the same row while we are acquiring these bytes.
		const [marked, , saved] = await expenseActorBatch<ShareRow>(
			database,
			householdId,
			actor.id,
			timestamp,
			[
				database
					.prepare(
						`UPDATE expense_shares
					 SET status = 'paid',
					     paid_at = CASE WHEN status = 'paid' THEN paid_at ELSE ? END,
					     marked_by_user_id = CASE WHEN status = 'paid' THEN marked_by_user_id ELSE ? END,
					     bulk_payment_id = CASE WHEN status = 'paid' THEN bulk_payment_id ELSE NULL END,
					     updated_at = ?
					 WHERE ${REVIEWED_SHARE}
					 RETURNING id`,
					)
					.bind(
						timestamp,
						actor.id,
						timestamp,
						...reviewedShareParams(householdId, actor, access.target),
					),
				database
					.prepare(
						`INSERT INTO expense_share_payment_proofs
					 (share_id, object_key, filename, content_type, size_bytes,
					  uploaded_by_user_id, uploaded_at)
					 SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1
					 ON CONFLICT(share_id) DO UPDATE SET
					   object_key = excluded.object_key,
					   filename = excluded.filename,
					   content_type = excluded.content_type,
					   size_bytes = excluded.size_bytes,
					   uploaded_by_user_id = excluded.uploaded_by_user_id,
					   uploaded_at = excluded.uploaded_at`,
					)
					.bind(
						id,
						metadata.objectKey,
						metadata.filename,
						metadata.contentType,
						metadata.sizeBytes,
						actor.id,
						timestamp,
					),
				database.prepare(`${SHARE_SELECT} WHERE s.id = ?`).bind(householdId, id),
			],
		);
		if (marked.results.length === 0) return { kind: "changed" };
		const updated = saved.results[0];
		if (updated?.proof_object_key !== metadata.objectKey)
			throw new Error("Payment proof was not confirmed.");
		return { kind: "updated", share: mapShare(updated) };
	});
}
