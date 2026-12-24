import "server-only";

import { Err, Ok, type Result } from "ts-results";
import type { z } from "zod";
import { getBindings, getDatabase } from "@/lib/db/bindings";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import { lookupReimbursement, recordReimbursement } from "@/lib/db/reimbursements";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import {
	attachTransferProof,
	findSimilarTransfers,
	findTransferByKey,
	findTransferDetail,
} from "@/lib/db/transfer-history";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import { previewActorBulkPayment } from "@/lib/services/bulk-payments";
import { deletePaymentProofObjectIfUnreferenced } from "@/lib/services/files";
import type { MemberActor } from "@/lib/types/actor";
import type { PaymentProofStorageMetadata } from "@/lib/types/payment-proof";
import type { RecordReimbursementSchema } from "@/lib/types/reimbursement";
import type { RecordedTransfer, TransferReview } from "@/lib/types/transfer";
import { allocateTransfer } from "@/lib/util/allocate-transfer";
import { bytesToBase64Url } from "@/lib/util/encoding";
import {
	createTransferProofObjectKey,
	validatePaymentProofMetadata,
} from "@/lib/util/payment-proofs";
import { validateReceiptSignature } from "@/lib/util/receipts";
import { createTransferConfirmation } from "@/lib/util/transfers";

/**
 * Reviewing and recording transfers for whoever is acting, shared by the web app and, later, MCP.
 * Corrections have no file or recipient to validate, so they live in `@/lib/db/transfers`.
 */

export type TransferServiceError =
	| { kind: "database_error" }
	/** The person left the household, or lost access, while the request was running. */
	| { kind: "forbidden" }
	| { kind: "invalid_proof"; message: string }
	| { kind: "storage_error" };

type InvalidTarget =
	{ kind: "not_found" } | { kind: "self_target" } | { kind: "unsupported_currency" };

export type TransferReviewOutcome =
	| InvalidTarget
	| { availableMinor: number; kind: "insufficient_balance" }
	/** A chosen expense is no longer owed to that person. */
	| { kind: "selection_unavailable" }
	| { candidateIds: string[]; kind: "review"; review: TransferReview };

export type TransferRecordOutcome =
	| InvalidTarget
	| { kind: "redirect_review_required" }
	/** Nothing was written. `current` is what recording the same request would do now. */
	| { current: Exclude<TransferReviewOutcome, InvalidTarget>; kind: "changed" }
	/** The key already recorded something else. Null when it belongs to another household. */
	| { kind: "conflict"; transferId: string | null }
	| ({ kind: "recorded" } & RecordedTransfer);

export interface TransferProofFile {
	bytes: Uint8Array;
	contentType: string;
	filename: string;
}

type RecordInput = z.infer<typeof RecordReimbursementSchema> & { confirmationToken: string };

function invalidTarget(outcome: TransferReviewOutcome): outcome is InvalidTarget {
	return (
		outcome.kind === "not_found" ||
		outcome.kind === "self_target" ||
		outcome.kind === "unsupported_currency"
	);
}

function databaseError({ cause }: DbError): TransferServiceError {
	return { kind: isExpenseActorForbidden(cause) ? "forbidden" : "database_error" };
}

/** Shows what an exact amount would pay and everything that could make recording it a mistake. */
export async function reviewActorTransfer(
	actor: MemberActor,
	input: {
		amountMinor: number;
		expenseIds?: string[];
		paidOn?: string;
		paidToParticipantId: string;
	},
): Promise<Result<TransferReviewOutcome, TransferServiceError>> {
	const debt = await previewActorBulkPayment(input.paidToParticipantId, actor);
	if (debt.err) return debt;
	if (debt.val.kind !== "preview") return Ok(debt.val);
	const { amountDueToMeMinor, obligations, paidToParticipant, totalAmountMinor, unapplied } =
		debt.val.preview;
	// The total and the allocation must describe one snapshot, even if another expense arrives.
	// Reversing the complete (date, creation time, id) order matches the final payment check.
	let eligible = obligations.toReversed();
	if (input.expenseIds) {
		const owed = new Map(obligations.map((line) => [line.expenseId, line]));
		if (input.expenseIds.some((id) => !owed.has(id))) return Ok({ kind: "selection_unavailable" });
		eligible = input.expenseIds.map((id) => owed.get(id)!);
	}
	const lines = allocateTransfer(eligible, input.amountMinor);
	if (!lines) {
		return Ok({
			availableMinor: eligible.reduce((sum, line) => sum + line.remainingMinor, 0),
			kind: "insufficient_balance",
		});
	}
	const candidates = await findSimilarTransfers(actor, input);
	if (candidates.err) return Err({ kind: "database_error" });
	const { similar, candidateIds } = candidates.val;
	const confirmationToken = await createTransferConfirmation({
		amountDueToMeMinor,
		creditorId: paidToParticipant.id,
		debtorId: actor.participantId,
		expenseIds: input.expenseIds,
		householdId: actor.householdId,
		lines,
		paidOn: input.paidOn,
		similarIds: similar.map(({ id }) => id),
		totalAmountMinor,
		transferId: null,
		unapplied,
	});
	return Ok({
		candidateIds,
		kind: "review",
		review: {
			amountMinor: input.amountMinor,
			confirmationToken,
			kind: "preview",
			lines,
			amountDueToMeMinor,
			paidToParticipant,
			remainingDebtMinor: totalAmountMinor - input.amountMinor,
			similar,
			unapplied,
		},
	});
}

async function contentDigest(bytes: Uint8Array): Promise<string> {
	return bytesToBase64Url(
		new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)),
	);
}

function readProof(
	file: TransferProofFile,
): Result<Omit<PaymentProofStorageMetadata, "objectKey">, TransferServiceError> {
	try {
		const metadata = validatePaymentProofMetadata({ ...file, sizeBytes: file.bytes.byteLength });
		validateReceiptSignature(file.bytes, metadata.contentType);
		return Ok(metadata);
	} catch (cause) {
		return Err({
			kind: "invalid_proof",
			message: cause instanceof Error ? cause.message : "El comprobante no es válido.",
		});
	}
}

async function storeProof(proof: PaymentProofStorageMetadata, bytes: Uint8Array): Promise<boolean> {
	try {
		await getBindings().RECEIPTS.put(proof.objectKey, bytes, {
			httpMetadata: { contentType: proof.contentType },
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Records exactly what the person reviewed. A retry with the same key and data returns the original
 * transfer as it is now, and never replaces its proof. The file is part of the data: the same key
 * with another file, or without it, is a conflict instead of a silent success.
 */
export async function recordActorTransfer(
	actor: MemberActor,
	input: RecordInput,
	file: TransferProofFile | null,
): Promise<Result<TransferRecordOutcome, TransferServiceError>> {
	const metadata = file && readProof(file);
	if (metadata?.err) return metadata;
	const proofDigest = file && (await contentDigest(file.bytes));
	const requestHash = await sha256Base64Url(
		JSON.stringify({
			target: input.paidToParticipantId,
			amount: input.amountMinor,
			expenses: input.expenseIds ?? null,
			proof: proofDigest,
			paidOn: input.paidOn,
		}),
	);
	const conflict = async (): Promise<Result<TransferRecordOutcome, TransferServiceError>> => {
		const recorded = await findTransferByKey(actor, input.idempotencyKey);
		return recorded.err
			? Err(databaseError(recorded.val))
			: Ok({ kind: "conflict", transferId: recorded.val });
	};

	const replay = async (): Promise<Result<TransferRecordOutcome, TransferServiceError> | null> => {
		let existing: Awaited<ReturnType<typeof lookupReimbursement>>;
		try {
			existing = await lookupReimbursement(
				actor.householdId,
				actor.userId,
				input,
				requestHash,
				getDatabase(),
				actor.former,
			);
		} catch {
			return Err({ kind: "database_error" });
		}
		if (existing?.kind === "conflict") return conflict();
		return existing && Ok({ ...existing, replayed: true });
	};
	const existing = await replay();
	if (existing) return existing;

	// Checked before uploading, so a stale review or a wrong amount never stores a file.
	const current = await reviewActorTransfer(actor, input);
	if (current.err) return current;
	if (
		current.val.kind !== "review" ||
		current.val.review.confirmationToken !== input.confirmationToken
	)
		// The debt may differ only because an identical submission has just paid it.
		return (
			(await replay()) ??
			Ok(invalidTarget(current.val) ? current.val : { current: current.val, kind: "changed" })
		);

	const id = crypto.randomUUID();
	const proof = metadata && {
		...metadata.val,
		objectKey: createTransferProofObjectKey(id, proofDigest!, metadata.val.contentType),
	};
	if (proof && !(await storeProof(proof, file.bytes))) {
		await deletePaymentProofObjectIfUnreferenced(proof.objectKey);
		return Err({ kind: "storage_error" });
	}
	const { candidateIds, review } = current.val;
	const recorded = await safeDbCall(() =>
		recordReimbursement(input, actor, requestHash, proof, getDatabase(), {
			id,
			candidateIds,
			review,
		}),
	);
	// After a lost response, the payment can still commit even if no reference is visible yet.
	// Only a refusal or a replay can leave this attempt's unique upload unused.
	if (
		proof &&
		(recorded.ok
			? recorded.val.kind !== "recorded" || recorded.val.replayed
			: isExpenseActorForbidden(recorded.val.cause))
	)
		await deletePaymentProofObjectIfUnreferenced(proof.objectKey);
	if (recorded.err) return Err(databaseError(recorded.val));
	if (
		recorded.val.kind === "recorded" ||
		recorded.val.kind === "unsupported_currency" ||
		recorded.val.kind === "redirect_review_required"
	)
		return Ok(recorded.val);
	if (recorded.val.kind === "conflict") return conflict();
	const changed = await reviewActorTransfer(actor, input);
	if (changed.err) return changed;
	if (invalidTarget(changed.val)) return Ok(changed.val);
	return Ok({ current: changed.val, kind: "changed" });
}

/**
 * Adds a proof to a transfer recorded without one, or adds another. Files already attached are kept.
 */
export async function attachActorTransferProof(
	actor: MemberActor,
	transferId: string,
	file: TransferProofFile,
): Promise<
	Result<
		{ kind: "attached" | "not_found" | "unsupported_currency" | "voided" },
		TransferServiceError
	>
> {
	const metadata = readProof(file);
	if (metadata.err) return metadata;
	const transfer = await findTransferDetail(actor, transferId);
	if (transfer.err) return Err(databaseError(transfer.val));
	if (transfer.val?.debtorId !== actor.participantId) return Ok({ kind: "not_found" });
	if (transfer.val.voidedAt) return Ok({ kind: "voided" });
	if (transfer.val.unsupportedCurrency) return Ok({ kind: "unsupported_currency" });
	const proof = {
		...metadata.val,
		objectKey: createTransferProofObjectKey(
			transferId,
			await contentDigest(file.bytes),
			metadata.val.contentType,
		),
	};
	// The key is the file's content, so a failure here leaves the object: a retry sent at the same
	// time may already be using it.
	if (!(await storeProof(proof, file.bytes))) return Err({ kind: "storage_error" });
	const attached = await attachTransferProof(actor, transferId, proof);
	if (attached.err) return Err(databaseError(attached.val));
	// A refusal is definitive. Keep any earlier reference to these same bytes.
	if (attached.val !== "attached") await deletePaymentProofObjectIfUnreferenced(proof.objectKey);
	return Ok({ kind: attached.val });
}
