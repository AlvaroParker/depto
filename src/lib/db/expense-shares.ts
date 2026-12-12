import "server-only";

import { expenseActorBatch } from "./expense-history";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { ExpenseShare, ExpenseSplitMode, ShareStatus } from "@/lib/types/expense";
import type { PaymentProofStorageMetadata, StoredPaymentProof } from "@/lib/types/payment-proof";

interface ShareRow {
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

type ShareMutationDenied =
	| { kind: "not_found" }
	| { kind: "payer_immutable" }
	| { kind: "zero_amount" }
	| { kind: "unsupported_currency" }
	| { kind: "forbidden" };

export type ShareMutation =
	| {
			kind: "updated";
			removedProofObjectKey: string | null;
			share: ExpenseShare;
	  }
	| ShareMutationDenied;

export type PaymentProofMutation =
	| {
			kind: "updated";
			previousObjectKey: string | null;
			share: ExpenseShare;
	  }
	| { kind: "changed" }
	| ShareMutationDenied;

/** Server-side snapshot taken before reading the file. The R2 key stays on the server. */
export interface PaymentProofTarget {
	share: ExpenseShare;
	payerId: string;
	proofKey: string | null;
}

export type ShareMutationAccess =
	{ kind: "allowed"; target: PaymentProofTarget } | ShareMutationDenied;

export type OpenShareAmountMutation =
	| { kind: "updated"; shares: ExpenseShare[] }
	| { kind: "not_found" }
	| { kind: "not_open" }
	| { kind: "payer_immutable" }
	| { kind: "paid_locked" }
	| { kind: "amount_exceeds_total" }
	| { kind: "unsupported_currency" }
	| { kind: "forbidden" };

// Recheck in the batch, including writes that would remove a proof or reverse an allocation.
const CLP_SHARE = `SELECT s.id FROM expense_shares s JOIN expenses e ON e.id = s.expense_id
	WHERE s.id = ? AND e.household_id = ? AND e.deleted_at IS NULL AND e.currency = 'CLP'`;

const SHARE_SELECT = `
	SELECT s.id, s.expense_id, s.share_amount_minor,s.reimbursed_minor,s.remaining_minor, s.status, s.paid_to_participant_id,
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
		.prepare(`${SHARE_SELECT} WHERE s.expense_id = ? ORDER BY p.sort_order ASC`)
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
	return {
		kind: "allowed",
		target: { share: mapShare(row), payerId: row.expense_payer_id, proofKey: row.proof_object_key },
	};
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
	householdId: string,
	id: string,
	database: D1Database = getDatabase(),
): Promise<Result<StoredPaymentProof | null, DbError>> {
	return safeDbCall(async () => {
		const row = await readShare(database, householdId, id);
		return row ? mapStoredProof(row) : null;
	});
}

export async function countPaymentProofObjectReferences(
	objectKey: string,
	database: D1Database = getDatabase(),
): Promise<Result<number, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				"SELECT (SELECT COUNT(*) FROM expense_share_payment_proofs WHERE object_key = ?1) + (SELECT COUNT(*) FROM reimbursements WHERE proof_key = ?1) AS total",
			)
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

export async function updateShareStatus(
	householdId: string,
	id: string,
	status: "pending" | "paid",
	actor: ShareMutationActor,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<ShareMutation, DbError>> {
	return safeDbCall(async () => {
		const existing = await readShare(database, householdId, id);
		const access = accessFor(existing, actor);
		if (access.kind !== "allowed") return access;
		if (!existing) throw new Error("Allowed share access requires an existing share.");
		const proof = mapStoredProof(existing);
		if (existing.status === status) {
			return { kind: "updated", removedProofObjectKey: null, share: mapShare(existing) };
		}
		const timestamp = now.toISOString();
		const statements: D1PreparedStatement[] = [];
		// Reopening a share undoes whatever completed it. When recorded transfers alone paid it,
		// reverse them. When a manual or bulk mark completed a partial balance, keep the transfers
		// that were really made and only reopen the rest.
		if (status === "pending") {
			statements.push(
				database
					.prepare(
						`UPDATE reimbursement_allocations SET reversed_at=?,reversed_by_user_id=?
				WHERE share_id=(${CLP_SHARE}) AND reversed_at IS NULL
				AND EXISTS(SELECT 1 FROM expense_shares WHERE id=? AND status='paid' AND partial_paid_minor=share_amount_minor)`,
					)
					.bind(timestamp, actor.id, id, householdId, id),
			);
		}
		if (status === "pending" && proof) {
			statements.push(
				database
					.prepare(`DELETE FROM expense_share_payment_proofs WHERE share_id = (${CLP_SHARE})`)
					.bind(id, householdId),
			);
		}
		statements.push(
			database
				.prepare(
					`UPDATE expense_shares
					 SET partial_paid_minor = CASE WHEN ? = 'pending' AND partial_paid_minor = share_amount_minor THEN 0 ELSE partial_paid_minor END, status = ?, paid_at = ?, marked_by_user_id = ?, updated_at = ?,
					     bulk_payment_id = NULL
					 WHERE id = (${CLP_SHARE}) AND status = ? AND share_amount_minor > 0`,
				)
				.bind(
					status,
					status,
					status === "paid" ? timestamp : null,
					status === "paid" ? actor.id : null,
					timestamp,
					id,
					householdId,
					existing.status,
				),
		);
		await expenseActorBatch(database, householdId, actor.id, timestamp, statements);
		const updated = await readShare(database, householdId, id);
		if (!updated) return { kind: "not_found" };
		if (updated.expense_currency !== "CLP") return { kind: "unsupported_currency" };
		return {
			kind: "updated",
			removedProofObjectKey: status === "pending" ? (proof?.objectKey ?? null) : null,
			share: mapShare(updated),
		};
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
		await expenseActorBatch(database, householdId, actor.id, timestamp, [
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
		]);

		const updated = await readShare(database, householdId, id);
		if (!updated) return { kind: "not_found" };
		if (updated.expense_currency !== "CLP") return { kind: "unsupported_currency" };
		if (updated.expense_split_mode !== "open") return { kind: "not_open" };
		if (updated.reimbursed_minor > 0) return { kind: "paid_locked" };
		if (updated.share_amount_minor !== shareAmountMinor) return { kind: "amount_exceeds_total" };
		return {
			kind: "updated",
			shares: (await readExpenseShares(database, householdId, existing.expense_id)).map(mapShare),
		};
	});
}

export async function attachSharePaymentProof(
	householdId: string,
	reviewed: string | PaymentProofTarget,
	metadata: PaymentProofStorageMetadata,
	actor: ShareMutationActor,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<PaymentProofMutation, DbError>> {
	return safeDbCall(async () => {
		const access =
			typeof reviewed === "string"
				? accessFor(await readShare(database, householdId, reviewed), actor)
				: { kind: "allowed" as const, target: reviewed };
		if (access.kind !== "allowed") return access;
		const { share, payerId, proofKey: previousObjectKey } = access.target;
		const { id } = share;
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
					 WHERE id = (${CLP_SHARE} AND e.paid_by_participant_id = ?)
					   AND participant_id = ? AND status = ? AND status != 'settled'
					   AND share_amount_minor = ? AND remaining_minor = ? AND paid_at IS ?
					   AND (SELECT object_key FROM expense_share_payment_proofs
					        WHERE share_id = expense_shares.id) IS ?
					 RETURNING id`,
					)
					.bind(
						timestamp,
						actor.id,
						timestamp,
						id,
						householdId,
						payerId,
						actor.participantId,
						share.status,
						share.shareAmountMinor,
						share.remainingMinor,
						share.paidAt,
						previousObjectKey,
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
		return { kind: "updated", previousObjectKey, share: mapShare(updated) };
	});
}
