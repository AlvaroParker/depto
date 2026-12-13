import "server-only";

import { Ok, type Result } from "ts-results";
import { matchesPaymentReview, paymentReview } from "@/lib/const/payment-proofs";
import {
	findShareByExpenseAndParticipant,
	needsShareIdentity,
	type ShareMutation,
	updateOpenShareAmount,
	updateShareStatus,
} from "@/lib/db/expense-shares";
import type { DbError } from "@/lib/db/safe-db-call";
import type { MemberActor } from "@/lib/types/actor";
import type { ExpenseShare } from "@/lib/types/expense";

export async function resolveActorShare(expenseId: string, actor: MemberActor) {
	return findShareByExpenseAndParticipant(actor.householdId, expenseId, actor.participantId);
}

/**
 * Finds the share a payment was reviewed for. Correcting who paid an expense replaces its shares,
 * so the share ID stands for both the amount and the creditor. Use it for the write as well: if
 * the share is replaced in between, nothing matches.
 *
 * A client naming only the expense cannot distinguish a replaced payment or a new creditor.
 */
export async function resolveReviewedShare(
	expenseId: string,
	actor: MemberActor,
	reviewedShareId?: string,
	review?: string,
	requestedStatus?: "paid" | "pending",
	expectedRemainingMinor?: number,
): Promise<
	Result<{ kind: "current"; share: ExpenseShare } | { kind: "changed" | "not_found" }, DbError>
> {
	const found = await resolveActorShare(expenseId, actor);
	if (found.err) return found;
	const share = found.val;
	if (!share) return Ok({ kind: "not_found" });
	// A retry for the same share may already have succeeded. The write checks this
	// snapshot again, so a later reversal cannot turn that no-op into a payment.
	const alreadySet = requestedStatus === share.status;
	if (!alreadySet && !matchesPaymentReview(share, review, expectedRemainingMinor))
		return Ok({ kind: "changed" });
	if (reviewedShareId !== undefined)
		return Ok(share.id === reviewedShareId ? { kind: "current", share } : { kind: "changed" });
	if (!share.paidToParticipantId) return Ok({ kind: "current", share });
	const needsIdentity = await needsShareIdentity(
		actor.householdId,
		expenseId,
		actor.participantId,
		share.paidToParticipantId,
		share.id,
	);
	if (needsIdentity.err) return needsIdentity;
	return Ok(needsIdentity.val ? { kind: "changed" } : { kind: "current", share });
}

export async function setActorPaymentStatus(
	expenseId: string,
	status: "paid" | "pending",
	actor: MemberActor,
	expectedRemainingMinor?: number,
	reviewedShareId?: string,
	review?: string,
): Promise<Result<ShareMutation, DbError>> {
	const reviewed = await resolveReviewedShare(
		expenseId,
		actor,
		reviewedShareId,
		review,
		status,
		expectedRemainingMinor,
	);
	if (reviewed.err) return reviewed;
	if (reviewed.val.kind !== "current") return Ok({ kind: reviewed.val.kind });
	const result = await updateShareStatus(
		actor.householdId,
		reviewed.val.share.id,
		status,
		{ id: actor.userId, participantId: actor.participantId },
		undefined,
		undefined,
		expectedRemainingMinor,
		paymentReview(reviewed.val.share),
	);
	if (result.err || result.val.kind !== "not_found") return result;
	// The reviewed share is gone. Unless the whole debt is, a correction has just replaced it.
	const current = await resolveActorShare(expenseId, actor);
	if (current.err) return current;
	return Ok({ kind: current.val ? "changed" : "not_found" });
}

export async function updateActorOpenShareAmount(
	expenseId: string,
	amountMinor: number,
	actor: MemberActor,
) {
	const share = await resolveActorShare(expenseId, actor);
	if (share.err || !share.val) return share;
	return updateOpenShareAmount(actor.householdId, share.val.id, amountMinor, {
		id: actor.userId,
		participantId: actor.participantId,
	});
}
