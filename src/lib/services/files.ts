import "server-only";

import { Ok, type Result } from "ts-results";
import {
	attachExpenseReceipt,
	attachExpenseReceiptIfMissing,
	findExpenseReceipt,
} from "@/lib/db/receipts";
import {
	attachSharePaymentProof,
	authorizeSharePaymentProofUpload,
	countPaymentProofObjectReferences,
	type PaymentProofTarget,
} from "@/lib/db/expense-shares";
import { getBindings, getDatabase } from "@/lib/db/bindings";
import { isReceiptObjectReferenced } from "@/lib/db/expense-drafts";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import { findExpenseById } from "@/lib/db/expenses";
import type { DbError } from "@/lib/db/safe-db-call";
import type { AcquiredMcpFile } from "@/lib/mcp/files";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { MemberActor } from "@/lib/types/actor";
import { type ReceiptMetadata, REPLACES_NO_RECEIPT, type StoredReceipt } from "@/lib/types/receipt";
import type { ExpenseShare } from "@/lib/types/expense";
import {
	createPaymentProofObjectKey,
	validatePaymentProofMetadata,
} from "@/lib/util/payment-proofs";
import {
	createReceiptObjectKey,
	validateReceiptSignature,
	validateReceiptMetadata,
} from "@/lib/util/receipts";

export interface ReceiptStorageDependencies {
	database: D1Database;
	receipts: R2Bucket;
}

type ReceiptWrite = "attached" | "failed" | "unconfirmed";
export type ReceiptStreamAttachmentOutcome = {
	kind: ReceiptWrite | "already_attached" | "not_found";
};

export async function readExactReceiptBytes(
	stream: unknown,
	expectedSize: number,
): Promise<Uint8Array> {
	if (!stream || typeof (stream as ReadableStream).getReader !== "function") {
		throw new Error("The receipt stream is not readable.");
	}
	const reader = (stream as ReadableStream<unknown>).getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!(value instanceof Uint8Array)) throw new Error("The receipt stream must contain bytes.");
			size += value.byteLength;
			if (size > expectedSize) throw new Error("The receipt is larger than declared.");
			chunks.push(value);
		}
		if (size !== expectedSize) throw new Error("The receipt size does not match its metadata.");
	} catch (error) {
		await reader.cancel(error).catch(() => undefined);
		throw error;
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

export async function attachReceiptStreamIfMissing(
	actor: MemberActor,
	expenseId: string,
	input: { contentType: string; filename: string; sizeBytes: number },
	stream: unknown,
	dependencies: ReceiptStorageDependencies,
): Promise<ReceiptStreamAttachmentOutcome> {
	const metadata = validateReceiptMetadata(input);
	const { householdId } = actor;
	const existing = await findExpenseReceipt(householdId, expenseId, dependencies.database);
	if (existing.err) {
		await (stream as ReadableStream | undefined)?.cancel?.().catch(() => undefined);
		return { kind: "failed" };
	}
	if (existing.val) {
		await (stream as ReadableStream | undefined)?.cancel?.().catch(() => undefined);
		return { kind: "already_attached" };
	}
	const objectKey = createReceiptObjectKey(expenseId, metadata.contentType);
	try {
		const bytes = await readExactReceiptBytes(stream, metadata.sizeBytes);
		validateReceiptSignature(bytes, metadata.contentType);
		await dependencies.receipts.put(objectKey, bytes, {
			httpMetadata: { contentType: metadata.contentType },
		});
	} catch {
		await (stream as ReadableStream | undefined)?.cancel?.().catch(() => undefined);
		await dependencies.receipts.delete(objectKey).catch(() => undefined);
		return { kind: "failed" };
	}
	// Once the write has started, a missing reference can still turn up after the read.
	// Only an answered refusal makes it safe to discard the upload.
	const result = await attachExpenseReceiptIfMissing(
		actor,
		expenseId,
		{ ...metadata, objectKey },
		dependencies.database,
	);
	if (result.err) {
		const reconciled = await findExpenseReceipt(householdId, expenseId, dependencies.database);
		if (reconciled.err) return { kind: "unconfirmed" };
		if (reconciled.val?.objectKey === objectKey) {
			return { kind: "attached" };
		}
		return { kind: "unconfirmed" };
	}
	if (result.val.kind !== "attached")
		await dependencies.receipts.delete(objectKey).catch(() => undefined);
	return { kind: result.val.kind };
}

export async function attachMcpReceipt(
	actor: MemberActor,
	expenseId: string,
	file: AcquiredMcpFile,
	onlyIfMissing = false,
): Promise<ReceiptWrite> {
	const bindings = getBindings();
	const metadata = validateReceiptMetadata({ ...file, sizeBytes: file.bytes.byteLength });
	validateReceiptSignature(file.bytes, metadata.contentType);
	if (onlyIfMissing) {
		const outcome = await attachReceiptStreamIfMissing(
			actor,
			expenseId,
			metadata,
			new ReadableStream({
				start(controller) {
					controller.enqueue(file.bytes);
					controller.close();
				},
			}),
			{ database: bindings.DB, receipts: bindings.RECEIPTS },
		);
		if (outcome.kind === "not_found") return "failed";
		// Another upload can win between expense creation and attaching this file.
		return outcome.kind === "already_attached" ? "unconfirmed" : outcome.kind;
	}
	const contentType = metadata.contentType;
	const objectKey = createReceiptObjectKey(expenseId, contentType);
	try {
		await bindings.RECEIPTS.put(objectKey, file.bytes, {
			httpMetadata: { contentType: file.contentType },
		});
	} catch {
		await bindings.RECEIPTS.delete(objectKey).catch(() => undefined);
		return "failed";
	}
	const result = await attachExpenseReceipt(actor, expenseId, {
		contentType,
		filename: metadata.filename,
		objectKey,
		sizeBytes: file.bytes.byteLength,
	});
	if (result.err) {
		// D1 may commit before or after this check. Keep both objects if we cannot confirm.
		const stored = await findExpenseReceipt(actor.householdId, expenseId);
		return stored.ok && stored.val?.objectKey === objectKey ? "attached" : "unconfirmed";
	}
	if (!result.val.attached) {
		await bindings.RECEIPTS.delete(objectKey).catch(() => undefined);
		return "failed";
	}
	if (result.val.previousObjectKey)
		await bindings.RECEIPTS.delete(result.val.previousObjectKey).catch(() => undefined);
	return "attached";
}

/** What a person may see of the stored file, with an identity that does not reveal its key. */
async function describeStoredReceipt(receipt: ReceiptMetadata | null) {
	return (
		receipt && {
			filename: receipt.filename,
			id: await sha256Base64Url(receipt.objectKey),
			sizeBytes: receipt.sizeBytes,
		}
	);
}

export async function findStoredReceipt(
	householdId: string,
	expenseId: string,
	database: D1Database = getDatabase(),
): Promise<Result<StoredReceipt | null, DbError>> {
	const found = await findExpenseReceipt(householdId, expenseId, database);
	return found.err ? found : Ok(await describeStoredReceipt(found.val));
}

/** Keeps the object unless the database confirms that nothing uses it. */
async function deleteReceiptObjectIfUnreferenced(objectKey: string): Promise<void> {
	const referenced = await isReceiptObjectReferenced(objectKey);
	if (referenced.err || referenced.val) return;
	await getBindings()
		.RECEIPTS.delete(objectKey)
		.catch(() => undefined);
}

export type ReviewedReceiptOutcome =
	{ kind: ReceiptWrite | "not_found" } | { kind: "changed"; receipt: StoredReceipt | null };

/**
 * Attaches a file only while the expense still has the one the person agreed to replace, or none.
 * Nothing is deleted until the database has confirmed which of the two files it kept.
 */
export async function attachReviewedReceipt(
	actor: MemberActor,
	expenseId: string,
	file: AcquiredMcpFile,
	replaces: string,
): Promise<ReviewedReceiptOutcome> {
	const { RECEIPTS } = getBindings();
	const metadata = validateReceiptMetadata({ ...file, sizeBytes: file.bytes.byteLength });
	validateReceiptSignature(file.bytes, metadata.contentType);

	const refuse = async (): Promise<ReviewedReceiptOutcome> => {
		const expense = await findExpenseById(actor.householdId, expenseId);
		const current = await findStoredReceipt(actor.householdId, expenseId);
		if (expense.err || current.err) return { kind: "failed" };
		// The same file is still there, so it was the person who lost access in the meantime.
		if (!expense.val || (current.val?.id ?? REPLACES_NO_RECEIPT) === replaces)
			return { kind: "not_found" };
		return { kind: "changed", receipt: current.val };
	};

	const previous = await findExpenseReceipt(actor.householdId, expenseId);
	if (previous.err) return { kind: "failed" };
	const stored = await describeStoredReceipt(previous.val);
	if ((stored?.id ?? REPLACES_NO_RECEIPT) !== replaces) return refuse();

	const objectKey = createReceiptObjectKey(expenseId, metadata.contentType);
	try {
		await RECEIPTS.put(objectKey, file.bytes, {
			httpMetadata: { contentType: metadata.contentType },
		});
	} catch {
		await RECEIPTS.delete(objectKey).catch(() => undefined);
		return { kind: "failed" };
	}
	const previousKey = previous.val?.objectKey ?? null;
	const result = await attachExpenseReceipt(
		actor,
		expenseId,
		{ ...metadata, objectKey },
		undefined,
		undefined,
		previousKey,
	);
	if (result.err) {
		// The write may have gone through, or may still do so. Only finding the new file in use
		// settles it. Otherwise both stay, because a leftover file is safer than a lost one.
		const referenced = await isReceiptObjectReferenced(objectKey);
		if (referenced.err || !referenced.val) return { kind: "unconfirmed" };
	} else if (!result.val.attached) {
		await RECEIPTS.delete(objectKey).catch(() => undefined);
		return refuse();
	}
	if (previousKey) await deleteReceiptObjectIfUnreferenced(previousKey);
	return { kind: "attached" };
}

/**
 * Discards an upload that no payment ended up using. Once a payment has used a file it is never
 * deleted, even if the file is replaced or the payment is reopened.
 */
export async function deletePaymentProofObjectIfUnreferenced(objectKey: string): Promise<void> {
	const references = await countPaymentProofObjectReferences(objectKey);
	if (references.err || references.val > 0) return;
	try {
		await getBindings().RECEIPTS.delete(objectKey);
	} catch {
		// The database association is authoritative; object cleanup is best effort.
	}
}

export type PaymentProofAttachment =
	| { kind: "attached"; share: ExpenseShare }
	| { kind: "redirect_review_required" }
	| { kind: "forbidden" }
	| { kind: "unsupported_currency" }
	/** The share was paid, reopened or recalculated after `expectedRemainingMinor` was read. */
	| { kind: "changed" }
	| { kind: "unconfirmed" }
	| { kind: "failed" };

/**
 * Stores a proof for the actor's own share and marks it paid if it is pending. Pass what the share
 * owed before the upload began, so a share reopened in the meantime is not paid again, and one paid
 * in the meantime keeps its own proof.
 */
export async function attachPaymentProofToShare(
	reviewed: string | PaymentProofTarget,
	file: AcquiredMcpFile,
	actor: MemberActor,
	expectedRemainingMinor?: number,
): Promise<PaymentProofAttachment> {
	const user = { id: actor.userId, participantId: actor.participantId };
	if (typeof reviewed === "string") {
		const access = await authorizeSharePaymentProofUpload(actor.householdId, reviewed, user);
		if (access.err || access.val.kind !== "allowed") return { kind: "failed" };
		reviewed = access.val.target;
	}
	if (
		expectedRemainingMinor !== undefined &&
		expectedRemainingMinor !== reviewed.share.remainingMinor
	)
		return { kind: "changed" };
	const bindings = getBindings();
	const metadata = validatePaymentProofMetadata({ ...file, sizeBytes: file.bytes.byteLength });
	validateReceiptSignature(file.bytes, metadata.contentType);
	const contentType = metadata.contentType;
	const objectKey = createPaymentProofObjectKey(reviewed.share.id, contentType);
	try {
		await bindings.RECEIPTS.put(objectKey, file.bytes, {
			httpMetadata: { contentType: file.contentType },
		});
	} catch {
		await deletePaymentProofObjectIfUnreferenced(objectKey);
		return { kind: "failed" };
	}
	const result = await attachSharePaymentProof(
		actor.householdId,
		reviewed,
		{
			contentType,
			filename: metadata.filename,
			objectKey,
			sizeBytes: file.bytes.byteLength,
		},
		user,
	);
	if (result.err) {
		if (!isExpenseActorForbidden(result.val.cause)) return { kind: "unconfirmed" };
		await deletePaymentProofObjectIfUnreferenced(objectKey);
		return { kind: "forbidden" };
	}
	if (result.val.kind !== "updated") {
		await deletePaymentProofObjectIfUnreferenced(objectKey);
		return result.val.kind === "unsupported_currency" ||
			result.val.kind === "redirect_review_required"
			? result.val
			: { kind: "changed" };
	}
	// An older proof can still belong to a recorded transfer.
	return { kind: "attached", share: result.val.share };
}
