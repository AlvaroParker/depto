import "server-only";

import type { Result } from "ts-results";
import type { z } from "zod";
import { getDatabase } from "@/lib/db/bindings";
import { expenseActorBatch } from "@/lib/db/expense-history";
import { activeParticipantIdSql } from "@/lib/db/membership-sql";
import {
	HAS_FOREIGN_ALLOCATION,
	HAS_FOREIGN_DEBT,
	hasForeignDebtSql,
} from "@/lib/db/payment-currency";
import { lookupReimbursement, recordReimbursement } from "@/lib/db/reimbursements";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { MemberActor } from "@/lib/types/actor";
import type { PaymentProofStorageMetadata } from "@/lib/types/payment-proof";
import type { RecordReimbursementSchema } from "@/lib/types/reimbursement";
import type {
	Transfer,
	TransferAllocation,
	TransferApplicationPreview,
	TransferPreview,
} from "@/lib/types/transfer";
import { allocateTransfer, type PayableExpense } from "@/lib/util/allocate-transfer";
import { createTransferConfirmation } from "@/lib/util/transfers";

/**
 * Previews and corrections for recorded transfers, shared by the web app and MCP.
 *
 * Only the person who owes the money can change their transfers. Each write repeats that check, and
 * the state the person reviewed, inside the transaction that applies it.
 */

/** Pending shares, oldest first, or in the order given. Binds household, debtor, creditor, ids. */
const ELIGIBLE_LINES = `SELECT s.id AS shareId, e.id AS expenseId, e.version AS expenseVersion, e.name,
	       e.expense_date AS expenseDate, s.remaining_minor AS remainingMinor,
	       (SELECT key FROM json_each(?4) WHERE value = e.id) AS position
	FROM expense_shares s JOIN expenses e ON e.id = s.expense_id
	WHERE e.household_id = ?1 AND e.deleted_at IS NULL AND NOT ${HAS_FOREIGN_DEBT}
	  AND s.participant_id = ?2 AND s.paid_to_participant_id = ?3 AND s.remaining_minor > 0
	  AND (?4 IS NULL OR e.id IN (SELECT value FROM json_each(?4)))
	ORDER BY position, e.expense_date, e.created_at, e.id`;

type UnsupportedCurrency = { kind: "unsupported_currency" };

async function eligibleLines(
	database: D1Database,
	people: { creditorId: string; debtorId: string; householdId: string },
	expenseIds: string[] | undefined,
): Promise<PayableExpense[] | UnsupportedCurrency> {
	const pair = [people.householdId, people.debtorId, people.creditorId];
	const rows = await database
		.prepare(ELIGIBLE_LINES)
		.bind(...pair, expenseIds ? JSON.stringify(expenseIds) : null)
		.all<PayableExpense>();
	if (
		!rows.results.length &&
		(await database
			.prepare(`SELECT 1 WHERE ${HAS_FOREIGN_DEBT}`)
			.bind(...pair)
			.first())
	)
		return { kind: "unsupported_currency" };
	// A selection that includes something unpayable is refused instead of paying only the rest.
	return expenseIds && rows.results.length !== expenseIds.length ? [] : rows.results;
}

/**
 * Shows what recording an exact amount would pay, without changing anything. Pass the confirmation
 * to `recordReviewedTransfer` to record it only if every line is still the same.
 */
export async function previewTransfer(
	actor: MemberActor,
	input: { amountMinor: number; expenseIds?: string[]; paidToParticipantId: string },
	database: D1Database = getDatabase(),
): Promise<
	Result<TransferPreview | UnsupportedCurrency | { kind: "insufficient_balance" }, DbError>
> {
	return safeDbCall(async () => {
		const people = {
			creditorId: input.paidToParticipantId,
			debtorId: actor.participantId,
			householdId: actor.householdId,
		};
		const eligible = await eligibleLines(database, people, input.expenseIds);
		if (!Array.isArray(eligible)) return eligible;
		const lines = allocateTransfer(eligible, input.amountMinor);
		if (!lines) return { kind: "insufficient_balance" };
		return {
			amountMinor: input.amountMinor,
			confirmationToken: await createTransferConfirmation({ ...people, lines, transferId: null }),
			kind: "preview",
			lines,
		};
	});
}

/**
 * Records a transfer exactly as `previewTransfer` showed it. The same transaction compares every
 * line with the live debt. A retry with the same key returns the original transfer, even if the
 * confirmation is no longer current.
 */
export async function recordReviewedTransfer(
	actor: MemberActor,
	input: z.infer<typeof RecordReimbursementSchema> & { confirmationToken: string },
	requestHash: string,
	proof: PaymentProofStorageMetadata | null,
	database: D1Database = getDatabase(),
) {
	return safeDbCall(async () => {
		const replay = async () => {
			const existing = await lookupReimbursement(
				actor.householdId,
				actor.userId,
				input.idempotencyKey,
				requestHash,
				database,
			);
			return existing && { ...existing, replayed: true };
		};
		const existing = await replay();
		if (existing) return existing;
		const preview = (await previewTransfer(actor, input, database)).unwrap();
		// The debt may differ only because an identical submission has just paid it.
		if (preview.kind === "unsupported_currency") return (await replay()) ?? preview;
		if (preview.kind !== "preview" || preview.confirmationToken !== input.confirmationToken)
			return (await replay()) ?? ({ kind: "changed" } as const);
		const recorded = await recordReimbursement(
			input,
			actor,
			requestHash,
			proof,
			database,
			preview.lines,
		);
		return recorded.kind === "insufficient_balance" ? ({ kind: "changed" } as const) : recorded;
	});
}

interface TransferRow {
	amountMinor: number;
	appliedMinor: number;
	creditorId: string;
	debtorId: string;
	evidence: Transfer["evidence"];
	heldMinor: number;
	id: string;
	paidOn: string | null;
	recordedAt: string;
	recordedByUserId: string;
	source: Transfer["source"];
	unappliedMinor: number;
	unsupportedCurrency: number;
	voidedAt: string | null;
	voidedByUserId: string | null;
}

async function readTransfer(
	database: D1Database,
	householdId: string,
	id: string,
): Promise<Transfer | null> {
	const [transfers, allocations, proofs] = await database.batch([
		database
			.prepare(
				`SELECT r.id, r.debtor_id AS debtorId, r.creditor_id AS creditorId,
				        r.amount_minor AS amountMinor, r.source, r.evidence, r.paid_on AS paidOn,
				        r.created_at AS recordedAt, r.user_id AS recordedByUserId,
				        r.voided_at AS voidedAt, r.voided_by_user_id AS voidedByUserId,
				        t.applied_minor AS appliedMinor, t.held_minor AS heldMinor,
				        t.unapplied_minor AS unappliedMinor, ${HAS_FOREIGN_ALLOCATION} AS unsupportedCurrency
				 FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id = r.id
				 WHERE r.household_id = ? AND r.id = ?`,
			)
			.bind(householdId, id),
		database
			.prepare(
				`SELECT a.id, a.expense_id AS expenseId, a.share_id AS shareId, e.name AS expenseName,
				        a.amount_minor AS amountMinor, a.applied_at AS appliedAt,
				        a.reversed_at AS releasedAt, a.reversed_by_user_id AS releasedByUserId,
				        a.release_reason AS releaseReason, e.deleted_at IS NOT NULL AS held
				 FROM reimbursement_allocations a JOIN expenses e ON e.id = a.expense_id
				 WHERE e.household_id = ? AND a.reimbursement_id = ? ORDER BY a.id`,
			)
			.bind(householdId, id),
		database
			.prepare(
				`SELECT p.id, p.expense_id AS expenseId, p.filename, p.content_type AS contentType,
				        p.size_bytes AS sizeBytes, p.uploaded_at AS uploadedAt,
				        p.uploaded_by_user_id AS uploadedByUserId
				 FROM reimbursement_proofs p JOIN reimbursements r ON r.id = p.reimbursement_id
				 WHERE r.household_id = ? AND r.id = ? ORDER BY p.id`,
			)
			.bind(householdId, id),
	]);
	const transfer = transfers.results[0] as unknown as TransferRow | undefined;
	if (!transfer) return null;
	return {
		...transfer,
		unsupportedCurrency: Boolean(transfer.unsupportedCurrency),
		allocations: (
			allocations.results as unknown as (Omit<TransferAllocation, "held"> & { held: number })[]
		).map((allocation) => ({
			...allocation,
			held: allocation.releasedAt === null && Boolean(allocation.held),
		})),
		proofs: proofs.results as unknown as Transfer["proofs"],
	};
}

export async function findTransfer(
	householdId: string,
	id: string,
	database: D1Database = getDatabase(),
): Promise<Result<Transfer | null, DbError>> {
	return safeDbCall(() => readTransfer(database, householdId, id));
}

/** Transfers with money that no expense uses, in either direction, oldest first. */
export async function listUnappliedTransfers(
	householdId: string,
	participantId: string,
	database: D1Database = getDatabase(),
): Promise<Result<Pick<Transfer, "creditorId" | "debtorId" | "id" | "unappliedMinor">[], DbError>> {
	return safeDbCall(async () => {
		const rows = await database
			.prepare(
				`SELECT r.id, r.debtor_id AS debtorId, r.creditor_id AS creditorId,
				        t.unapplied_minor AS unappliedMinor
				 FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id = r.id
				 WHERE r.household_id = ?1 AND ?2 IN (r.debtor_id, r.creditor_id)
				   AND t.unapplied_minor > 0 AND NOT ${HAS_FOREIGN_ALLOCATION}
				 ORDER BY r.created_at, r.id`,
			)
			.bind(householdId, participantId)
			.all<Pick<Transfer, "creditorId" | "debtorId" | "id" | "unappliedMinor">>();
		return rows.results;
	});
}

/**
 * Shows which pending expenses a transfer's unapplied money would pay, oldest first or in the order
 * given. It covers as much as it can and leaves the rest unapplied.
 */
export async function previewTransferApplication(
	actor: MemberActor,
	input: { expenseIds?: string[]; transferId: string },
	database: D1Database = getDatabase(),
): Promise<
	Result<TransferApplicationPreview | UnsupportedCurrency | { kind: "not_found" }, DbError>
> {
	return safeDbCall(async () => {
		const transfer = await readTransfer(database, actor.householdId, input.transferId);
		if (transfer?.debtorId !== actor.participantId) return { kind: "not_found" };
		if (transfer.unsupportedCurrency) return { kind: "unsupported_currency" };
		const people = {
			creditorId: transfer.creditorId,
			debtorId: transfer.debtorId,
			householdId: actor.householdId,
		};
		const eligible = await eligibleLines(database, people, input.expenseIds);
		if (!Array.isArray(eligible)) return eligible;
		const owed = eligible.reduce((sum, { remainingMinor }) => sum + remainingMinor, 0);
		const amountMinor = Math.min(owed, transfer.unappliedMinor);
		const lines = allocateTransfer(eligible, amountMinor) ?? [];
		return {
			amountMinor,
			confirmationToken: lines.length
				? await createTransferConfirmation({ ...people, lines, transferId: transfer.id })
				: null,
			kind: "preview",
			lines,
			unappliedAfterMinor: transfer.unappliedMinor - amountMinor,
		};
	});
}

export type TransferChange =
	| UnsupportedCurrency
	| { kind: "done"; replayed: boolean; transfer: Transfer }
	/** Something reviewed is different now. Nothing was written. */
	| { kind: "changed" }
	/** A deleted expense still holds the money. Restore the expense first. Nothing was written. */
	| { kind: "held" }
	| { kind: "not_found" };

const UNSUPPORTED_APPLICATION = `SELECT 1 FROM reimbursements r WHERE r.id = ?2 AND (
	${HAS_FOREIGN_ALLOCATION} OR ${hasForeignDebtSql("r.household_id", "r.debtor_id", "r.creditor_id")}
)`;

/**
 * Applies released money exactly as previewed. The confirmation identifies the application, so
 * repeating it returns the same result and never applies the money twice.
 */
export async function applyTransfer(
	actor: MemberActor,
	input: { confirmationToken: string; expenseIds?: string[]; transferId: string },
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<TransferChange, DbError>> {
	return safeDbCall(async () => {
		const alreadyApplied = async () => {
			const row = await database
				.prepare(
					`SELECT 1 FROM reimbursement_allocations a
					 JOIN reimbursements r ON r.id = a.reimbursement_id
					 WHERE r.id = ?3 AND r.household_id = ?1 AND a.operation_token = ?4
					   AND r.debtor_id = (${activeParticipantIdSql("?1", "?2")}) LIMIT 1`,
				)
				.bind(actor.householdId, actor.userId, input.transferId, input.confirmationToken)
				.first();
			return row !== null;
		};
		const done = async (replayed: boolean): Promise<TransferChange> => ({
			kind: "done",
			replayed,
			transfer: (await readTransfer(database, actor.householdId, input.transferId))!,
		});
		// Anything that looks different may only mean that an identical submission has just won.
		const unlessApplied = async (otherwise: TransferChange): Promise<TransferChange> =>
			(await alreadyApplied()) ? done(true) : otherwise;
		if (await alreadyApplied()) return done(true);
		const preview = (await previewTransferApplication(actor, input, database)).unwrap();
		if (preview.kind !== "preview") return unlessApplied(preview);
		if (preview.confirmationToken !== input.confirmationToken)
			return unlessApplied({ kind: "changed" });
		const timestamp = now.toISOString();
		const [applied, , unsupported] = await expenseActorBatch(
			database,
			actor.householdId,
			actor.userId,
			timestamp,
			[
				database
					.prepare(
						`WITH reviewed (share_id, expense_id, version, owed, amount, remaining) AS (
						   SELECT json_extract(value, '$.shareId'), json_extract(value, '$.expenseId'),
						          json_extract(value, '$.expenseVersion'), json_extract(value, '$.owedMinor'),
						          json_extract(value, '$.amountMinor'), json_extract(value, '$.remainingMinor')
						   FROM json_each(?1)
						 )
						 INSERT INTO reimbursement_allocations
						   (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor,
						    applied_at, applied_by_user_id, operation_token)
						 SELECT ?2, expense_id, share_id, amount, remaining, ?3, ?4, ?5 FROM reviewed
						 WHERE (SELECT unapplied_minor FROM reimbursement_totals WHERE reimbursement_id = ?2) = ?6
						   AND NOT EXISTS (${UNSUPPORTED_APPLICATION})
						   AND (SELECT COUNT(*) FROM reviewed) = (
						     SELECT COUNT(*) FROM reviewed v
						     JOIN expense_shares s ON s.id = v.share_id AND s.remaining_minor = v.owed
						     JOIN expenses e ON e.id = s.expense_id AND e.version = v.version
						       AND e.deleted_at IS NULL
						   )
						 RETURNING id`,
					)
					.bind(
						JSON.stringify(preview.lines),
						input.transferId,
						timestamp,
						actor.userId,
						input.confirmationToken,
						preview.amountMinor + preview.unappliedAfterMinor,
					),
				// A competing duplicate inserts nothing above, so changes() also keeps it from paying.
				database
					.prepare(
						`UPDATE expense_shares AS s
						 SET partial_paid_minor = s.partial_paid_minor + a.amount_minor,
						     status = CASE WHEN a.remaining_minor = 0 THEN 'paid' ELSE 'pending' END,
						     paid_at = CASE WHEN a.remaining_minor = 0 THEN ?1 END,
						     marked_by_user_id = CASE WHEN a.remaining_minor = 0 THEN ?2 END,
						     updated_at = ?1, bulk_payment_id = NULL
						 FROM reimbursement_allocations a
						 WHERE changes() > 0 AND a.reimbursement_id = ?3 AND a.operation_token = ?4
						   AND a.share_id = s.id`,
					)
					.bind(timestamp, actor.userId, input.transferId, input.confirmationToken),
				database
					.prepare(`${UNSUPPORTED_APPLICATION} AND r.household_id = ?1`)
					.bind(actor.householdId, input.transferId),
			],
		);
		if (applied.results.length) return done(false);
		return unlessApplied({ kind: unsupported.results.length ? "unsupported_currency" : "changed" });
	});
}

/**
 * Leaves the shares that lost money at `at` owing exactly what their remaining transfers do not
 * cover. Run it right after releasing their allocations, in the same batch. It does nothing to a
 * share whose transfers already cover what it shows as paid.
 */
function settleReleasedShares(database: D1Database, transferId: string, at: string) {
	const affected = `SELECT a.share_id FROM reimbursement_allocations a
		JOIN expense_share_coverage c ON c.share_id = a.share_id AND c.uncovered_minor > 0
		JOIN expenses e ON e.id = a.expense_id AND e.currency = 'CLP'
		WHERE a.reimbursement_id = ? AND a.reversed_at = ? AND a.release_reason IN ('released', 'voided')`;
	return [
		// The share is no longer paid as a whole, so what still applies counts as partial payments.
		database
			.prepare(
				`UPDATE reimbursement_allocations SET counted_as_partial = 1
				 WHERE reversed_at IS NULL AND by_mark = 1 AND share_id IN (${affected})`,
			)
			.bind(transferId, at),
		database
			.prepare(`DELETE FROM expense_share_payment_proofs WHERE share_id IN (${affected})`)
			.bind(transferId, at),
		database
			.prepare(
				`UPDATE expense_shares
				 SET partial_paid_minor = (
				       SELECT COALESCE(SUM(a.amount_minor), 0) FROM reimbursement_allocations a
				       WHERE a.share_id = expense_shares.id AND a.reversed_at IS NULL
				     ),
				     status = 'pending', paid_at = NULL, marked_by_user_id = NULL, bulk_payment_id = NULL,
				     updated_at = ?
				 WHERE id IN (${affected})`,
			)
			.bind(at, transferId, at),
	];
}

/**
 * Stops applying a transfer to one expense. The transfer still happened: its money stays unapplied
 * until it is applied elsewhere, and the expense is owed again.
 */
export async function releaseAllocation(
	actor: MemberActor,
	input: { allocationId: number; transferId: string },
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<TransferChange, DbError>> {
	return safeDbCall(async () => {
		const at = now.toISOString();
		const [released] = await expenseActorBatch(database, actor.householdId, actor.userId, at, [
			database
				.prepare(
					`UPDATE reimbursement_allocations
					 SET reversed_at = ?, reversed_by_user_id = ?, release_reason = 'released'
					 WHERE id = ? AND reimbursement_id = ? AND reversed_at IS NULL
					   AND EXISTS (
					     SELECT 1 FROM reimbursements r
					     WHERE r.id = reimbursement_id AND r.household_id = ? AND r.debtor_id = ?
					       AND NOT ${HAS_FOREIGN_ALLOCATION}
					   )
					   AND EXISTS (SELECT 1 FROM expenses e WHERE e.id = expense_id AND e.deleted_at IS NULL)
					 RETURNING id`,
				)
				.bind(
					at,
					actor.userId,
					input.allocationId,
					input.transferId,
					actor.householdId,
					actor.participantId,
				),
			...settleReleasedShares(database, input.transferId, at),
		]);
		const transfer = await readTransfer(database, actor.householdId, input.transferId);
		const allocation = transfer?.allocations.find(({ id }) => id === input.allocationId);
		if (!transfer || transfer.debtorId !== actor.participantId || !allocation)
			return { kind: "not_found" };
		if (!allocation.releasedAt && transfer.unsupportedCurrency)
			return { kind: "unsupported_currency" };
		if (!allocation.releasedAt) return { kind: allocation.held ? "held" : "changed" };
		return { kind: "done", replayed: released.results.length === 0, transfer };
	});
}

/**
 * Declares that a transfer never happened. It first releases whatever the transfer still pays, only
 * if that is exactly what was reviewed, so those expenses are owed again. This cannot be undone.
 */
export async function voidTransfer(
	actor: MemberActor,
	input: { activeAllocationIds: number[]; transferId: string },
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<TransferChange, DbError>> {
	return safeDbCall(async () => {
		const at = now.toISOString();
		const reviewed = JSON.stringify([...new Set(input.activeAllocationIds)]);
		const results = await expenseActorBatch(database, actor.householdId, actor.userId, at, [
			database
				.prepare(
					`UPDATE reimbursement_allocations
					 SET reversed_at = ?1, reversed_by_user_id = ?2, release_reason = 'voided'
					 WHERE reimbursement_id = ?3 AND reversed_at IS NULL
					   AND EXISTS (
					     SELECT 1 FROM reimbursements r
					     WHERE r.id = ?3 AND r.household_id = ?4 AND r.debtor_id = ?5 AND r.voided_at IS NULL
					       AND NOT ${HAS_FOREIGN_ALLOCATION}
					   )
					   AND (SELECT json_group_array(id) FROM (
					         SELECT a.id FROM reimbursement_allocations a
					         JOIN expenses e ON e.id = a.expense_id
					         WHERE a.reimbursement_id = ?3 AND a.reversed_at IS NULL
					           AND e.deleted_at IS NULL ORDER BY a.id))
					     = (SELECT json_group_array(value) FROM (SELECT value FROM json_each(?6) ORDER BY value))
					   AND NOT EXISTS (
					     SELECT 1 FROM reimbursement_allocations a JOIN expenses e ON e.id = a.expense_id
					     WHERE a.reimbursement_id = ?3 AND a.reversed_at IS NULL AND e.deleted_at IS NOT NULL
					   )`,
				)
				.bind(at, actor.userId, input.transferId, actor.householdId, actor.participantId, reviewed),
			...settleReleasedShares(database, input.transferId, at),
			database
				.prepare(
					`UPDATE reimbursements AS r SET voided_at = ?1, voided_by_user_id = ?2
					 WHERE id = ?3 AND household_id = ?4 AND debtor_id = ?5 AND voided_at IS NULL
					   AND NOT ${HAS_FOREIGN_ALLOCATION}
					   AND NOT EXISTS (
					     SELECT 1 FROM reimbursement_allocations
					     WHERE reimbursement_id = ?3 AND reversed_at IS NULL
					   )
					   AND json_array_length(?6) = (
					     SELECT COUNT(*) FROM reimbursement_allocations
					     WHERE reimbursement_id = ?3 AND reversed_at = ?1 AND release_reason = 'voided'
					   )
					 RETURNING id`,
				)
				.bind(at, actor.userId, input.transferId, actor.householdId, actor.participantId, reviewed),
		]);
		const transfer = await readTransfer(database, actor.householdId, input.transferId);
		if (transfer?.debtorId !== actor.participantId) return { kind: "not_found" };
		if (!transfer.voidedAt && transfer.unsupportedCurrency) return { kind: "unsupported_currency" };
		if (!transfer.voidedAt) return { kind: transfer.heldMinor > 0 ? "held" : "changed" };
		return { kind: "done", replayed: results.at(-1)!.results.length === 0, transfer };
	});
}
