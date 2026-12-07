import "server-only";

import {
	findShareByExpenseAndParticipant,
	updateOpenShareAmount,
	updateShareStatus,
} from "@/lib/db/expense-shares";
import { deletePaymentProofObjectIfUnreferenced } from "@/lib/services/files";
import type { MemberActor } from "@/lib/types/actor";

/** Reimbursement services act on the caller's own share, whatever their household role. */
export type ReimbursementActor = MemberActor;

export async function resolveActorShare(expenseId: string, actor: ReimbursementActor) {
	return findShareByExpenseAndParticipant(actor.householdId, expenseId, actor.participantId);
}

export async function setActorPaymentStatus(
	expenseId: string,
	status: "paid" | "pending",
	actor: ReimbursementActor,
) {
	const share = await resolveActorShare(expenseId, actor);
	if (share.err || !share.val) return share;
	const updated = await updateShareStatus(actor.householdId, share.val.id, status, {
		id: actor.userId,
		participantId: actor.participantId,
	});
	if (updated.ok && updated.val.kind === "updated" && updated.val.removedProofObjectKey) {
		await deletePaymentProofObjectIfUnreferenced(updated.val.removedProofObjectKey);
	}
	return updated;
}

export async function updateActorOpenShareAmount(
	expenseId: string,
	amountMinor: number,
	actor: ReimbursementActor,
) {
	const share = await resolveActorShare(expenseId, actor);
	if (share.err || !share.val) return share;
	return updateOpenShareAmount(actor.householdId, share.val.id, amountMinor, {
		id: actor.userId,
		participantId: actor.participantId,
	});
}
