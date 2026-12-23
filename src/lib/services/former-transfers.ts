import "server-only";

import { Err, Ok, type Result } from "ts-results";
import type { z } from "zod";
import { isSettlementLinked } from "@/lib/const/settlements";
import { getDatabase } from "@/lib/db/bindings";
import { getAccounts } from "@/lib/db/departure-accounts";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import { actorParticipantIdSql } from "@/lib/db/membership-sql";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import {
	applyTransfer,
	findTransfer,
	previewTransferApplication,
	type TransferChange,
	voidTransfer,
} from "@/lib/db/transfers";
import { reviewActorTransfer, type TransferServiceError } from "@/lib/services/transfers";
import type { FormerActor } from "@/lib/types/actor";
import type { FormerTransferPreviewSchema, FormerTransferReview } from "@/lib/types/departure";
import type { PaymentProofStorageMetadata } from "@/lib/types/payment-proof";
import type { VoidTransferReview } from "@/lib/types/transfer";

type UnsupportedCurrency = { kind: "unsupported_currency" };

function asError({ cause }: DbError): TransferServiceError {
	return { kind: isExpenseActorForbidden(cause) ? "forbidden" : "database_error" };
}

/**
 * Use the same review and retry rules as current members. Only return the person's own
 * outstanding lines and warnings, without the roster, matching transfers or payment keys.
 * A missing person and a person with no payable debt give the same response.
 */
export async function previewFormerTransfer(
	actor: FormerActor,
	input: z.infer<typeof FormerTransferPreviewSchema>,
): Promise<
	Result<
		| FormerTransferReview
		| UnsupportedCurrency
		| { kind: "unavailable" | "redirect_review_required" },
		TransferServiceError
	>
> {
	// A pending redirect must be resolved by its payer before either recipient can be paid.
	// The ledger trigger repeats this check if approval happens during the review or upload.
	const pending = await safeDbCall(() =>
		getDatabase()
			.prepare(
				`SELECT 1 FROM pending_redirects
				 WHERE household_id = ?1 AND payer_id = ?2 AND ?3 IN (creditor_id, recipient_id)
				   AND ?2 IN (${actorParticipantIdSql(actor, "?1", "?4")}) LIMIT 1`,
			)
			.bind(actor.householdId, actor.participantId, input.paidToParticipantId, actor.userId)
			.first(),
	);
	if (pending.err) return Err(asError(pending.val));
	if (pending.val) return Ok({ kind: "redirect_review_required" });
	const result = await reviewActorTransfer(actor, input);
	if (result.err) return result;
	if (result.val.kind === "unsupported_currency") return Ok(result.val);
	if (result.val.kind !== "review") return Ok({ kind: "unavailable" });
	const { amountMinor, confirmationToken, kind, lines, similar, unapplied } = result.val.review;
	return Ok({
		amountMinor,
		confirmationToken,
		kind,
		lines,
		similarCount: similar.length,
		unappliedMinor: unapplied?.amountMinor ?? 0,
	});
}

/** Shows which of the person's debts their released money would pay. */
export function previewFormerApplication(actor: FormerActor, transferId: string) {
	return previewTransferApplication(actor, { transferId });
}

/** Puts the person's own released money on what they still owe to the same recipient. */
export async function applyFormerTransfer(
	actor: FormerActor,
	input: { confirmationToken: string; transferId: string },
): Promise<Result<TransferChange, TransferServiceError>> {
	const applied = await applyTransfer(actor, input);
	return applied.err ? Err(asError(applied.val)) : applied;
}

/**
 * Corrects a transfer the person recorded by mistake after their access ended. Anything from before
 * belongs to the household's history, so it can only be corrected by agreement.
 */
export async function voidFormerTransfer(
	actor: FormerActor,
	input: VoidTransferReview & { transferId: string },
): Promise<Result<TransferChange, TransferServiceError>> {
	const transfer = await findTransfer(actor.householdId, input.transferId);
	if (transfer.err) return Err(asError(transfer.val));
	if (!transfer.val || !canVoidFormerTransfer(actor, transfer.val))
		return Ok({ kind: "not_found" });
	const voided = await voidTransfer(actor, input);
	if (voided.err && isSettlementLinked(voided.val.cause)) return Ok({ kind: "changed" });
	return voided.err ? Err(asError(voided.val)) : voided;
}

export function canVoidFormerTransfer(
	actor: Pick<FormerActor, "accessEndedAt" | "participantId" | "userId">,
	transfer: { debtorId: string; recordedAt: string; recordedByUserId: string | null },
): boolean {
	return (
		transfer.debtorId === actor.participantId &&
		transfer.recordedByUserId === actor.userId &&
		actor.accessEndedAt !== null &&
		transfer.recordedAt >= actor.accessEndedAt
	);
}

/**
 * A proof of a transfer that the person can see among their remaining obligations. Where the file is
 * stored comes from a second read, which checks again that the person is still out.
 */
export function findFormerTransferProof(actor: FormerActor, transferId: string, proofId: number) {
	return safeDbCall(async () => {
		const accounts = (await getAccounts(actor)).unwrap();
		const transfer = accounts?.transfers.find(({ id }) => id === transferId);
		if (!transfer?.proofIds.includes(proofId)) return null;
		return getDatabase()
			.prepare(
				`SELECT p.object_key AS objectKey, p.filename, p.content_type AS contentType, p.size_bytes AS sizeBytes
				 FROM reimbursement_proofs p JOIN reimbursements r ON r.id = p.reimbursement_id
				 WHERE p.id = ?1 AND r.id = ?2 AND r.household_id = ?4
				   AND ?3 IN (r.debtor_id, r.creditor_id)
				   AND ?3 IN (${actorParticipantIdSql(actor, "?4", "?5")})`,
			)
			.bind(proofId, transferId, actor.participantId, actor.householdId, actor.userId)
			.first<PaymentProofStorageMetadata>();
	});
}
