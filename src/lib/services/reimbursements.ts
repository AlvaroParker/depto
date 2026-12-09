import "server-only";

import {
	findShareByExpenseAndParticipant,
	updateOpenShareAmount,
	updateShareStatus,
} from "@/lib/db/expense-shares";
import { deletePaymentProofObjectIfUnreferenced } from "@/lib/services/files";
import type { MemberActor } from "@/lib/types/actor";

export async function resolveActorShare(expenseId: string, actor: MemberActor) {
	return findShareByExpenseAndParticipant(actor.householdId, expenseId, actor.participantId);
}

export async function setActorPaymentStatus(
	expenseId: string,
	status: "paid" | "pending",
	actor: MemberActor,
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
	actor: MemberActor,
) {
	const share = await resolveActorShare(expenseId, actor);
	if (share.err || !share.val) return share;
	return updateOpenShareAmount(actor.householdId, share.val.id, amountMinor, {
		id: actor.userId,
		participantId: actor.participantId,
	});
}
