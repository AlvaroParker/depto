import "server-only";

import { Err, Ok, type Result } from "ts-results";
import {
	findRecordedBulkPayment,
	payReviewedObligations,
	previewBulkPayment,
	type PayableBulkPaymentPreview,
} from "@/lib/db/bulk-payments";
import { getBindings, getDatabase } from "@/lib/db/bindings";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import { isRedirectReviewRequired } from "@/lib/const/redirect-review";
import type { MemberActor } from "@/lib/types/actor";
import type { BulkPaymentPreview, BulkPaymentResponse } from "@/lib/types/bulk-payment";
import type { PaymentProofContentType } from "@/lib/const/payment-proofs";
import type { PaymentProofStorageMetadata } from "@/lib/types/payment-proof";
import { createBulkPaymentProofObjectKey } from "@/lib/util/payment-proofs";
import { validateReceiptSignature } from "@/lib/util/receipts";
import { deletePaymentProofObjectIfUnreferenced } from "@/lib/services/files";

export interface BulkPaymentProofFile {
	bytes: Uint8Array;
	contentType: PaymentProofContentType;
	filename: string;
}

interface DatabaseError {
	kind: "database_error";
}

export type BulkPaymentServiceError =
	DatabaseError | { kind: "forbidden" } | { kind: "invalid_proof" } | { kind: "storage_error" };

type InvalidTarget =
	{ kind: "not_found" } | { kind: "self_target" } | { kind: "unsupported_currency" };

export type BulkPaymentOutcome =
	| InvalidTarget
	| { kind: "redirect_review_required" }
	| { kind: "confirmation_required" }
	| { kind: "changed"; preview: BulkPaymentPreview }
	| { kind: "paid"; payment: BulkPaymentResponse };

type ReviewedBulkPayment =
	BulkPaymentOutcome | { kind: "current"; preview: PayableBulkPaymentPreview };

export async function previewActorBulkPayment(
	paidToParticipantId: string,
	actor: MemberActor,
): Promise<
	Result<InvalidTarget | { kind: "preview"; preview: BulkPaymentPreview }, DatabaseError>
> {
	if (actor.participantId === paidToParticipantId) return Ok({ kind: "self_target" });
	const preview = await previewBulkPayment(
		actor.householdId,
		actor.participantId,
		paidToParticipantId,
		getDatabase(),
		actor,
	);
	if (preview.err) return Err({ kind: "database_error" });
	if (!preview.val) return Ok({ kind: "not_found" });
	return Ok("kind" in preview.val ? preview.val : { kind: "preview", preview: preview.val });
}

/** Compares a confirmation with the debt right now, or finds the payment it already made. */
async function reviewConfirmation(
	paidToParticipantId: string,
	confirmationToken: string,
	actor: MemberActor,
): Promise<Result<ReviewedBulkPayment, DatabaseError>> {
	const current = await previewActorBulkPayment(paidToParticipantId, actor);
	if (current.err) return current;
	if (current.val.kind === "not_found" || current.val.kind === "self_target")
		return Ok(current.val);
	const preview = current.val.kind === "preview" ? current.val.preview : null;
	if (preview?.confirmationToken === confirmationToken) {
		return Ok({
			kind: "current",
			preview: { ...preview, confirmationToken: preview.confirmationToken },
		});
	}
	const recorded = await findRecordedBulkPayment(actor, paidToParticipantId, confirmationToken);
	if (recorded.err) return Err({ kind: "database_error" });
	if (recorded.val) return Ok({ kind: "paid", payment: recorded.val });
	return Ok(preview ? { kind: "changed", preview } : { kind: "unsupported_currency" });
}

/**
 * Pays exactly what the actor reviewed. `loadProof` runs only once the confirmation is known to be
 * current, so a retry of a recorded payment succeeds even if its temporary file link has expired.
 */
export async function payAllActorDebt(
	paidToParticipantId: string,
	confirmationToken: string,
	loadProof: (() => Promise<BulkPaymentProofFile>) | null,
	actor: MemberActor,
	confirmedSeparateTransfer = false,
): Promise<Result<BulkPaymentOutcome, BulkPaymentServiceError>> {
	const reviewed = await reviewConfirmation(paidToParticipantId, confirmationToken, actor);
	if (reviewed.err) return reviewed;
	if (reviewed.val.kind !== "current") return Ok(reviewed.val);
	// Older clients forward an up-to-date token without displaying the unapplied money.
	// Require their explicit acknowledgment only for a new write, before loading any file.
	if (reviewed.val.preview.unapplied && !confirmedSeparateTransfer)
		return Ok({ kind: "confirmation_required" });

	let proof: PaymentProofStorageMetadata | null = null;
	if (loadProof) {
		let file: BulkPaymentProofFile;
		try {
			file = await loadProof();
			validateReceiptSignature(file.bytes, file.contentType);
		} catch {
			return Err({ kind: "invalid_proof" });
		}
		proof = {
			contentType: file.contentType,
			filename: file.filename,
			objectKey: createBulkPaymentProofObjectKey(file.contentType),
			sizeBytes: file.bytes.byteLength,
		};
		try {
			await getBindings().RECEIPTS.put(proof.objectKey, file.bytes, {
				httpMetadata: { contentType: file.contentType },
			});
		} catch {
			await deletePaymentProofObjectIfUnreferenced(proof.objectKey);
			return Err({ kind: "storage_error" });
		}
	}

	const paid = await payReviewedObligations(actor, reviewed.val.preview, proof);
	if (paid.ok && paid.val) return Ok({ kind: "paid", payment: paid.val });

	// Either the debt changed first, an identical confirmation won, or the database answer was lost.
	// A lost answer can precede the commit. Only a confirmed refusal rules out a later reference.
	const forbidden = paid.err && isExpenseActorForbidden(paid.val.cause);
	const redirect = paid.err && isRedirectReviewRequired(paid.val.cause);
	if (proof && (paid.ok || forbidden || redirect))
		await deletePaymentProofObjectIfUnreferenced(proof.objectKey);
	if (forbidden) return Err({ kind: "forbidden" });
	if (redirect) return Ok({ kind: "redirect_review_required" });
	const settled = await reviewConfirmation(paidToParticipantId, confirmationToken, actor);
	if (settled.err) return settled;
	if (settled.val.kind === "paid") return Ok(settled.val);
	if (paid.err) return Err({ kind: "database_error" });
	return Ok(
		settled.val.kind === "current"
			? { kind: "changed", preview: settled.val.preview }
			: settled.val,
	);
}
