"use client";

import { useEffect } from "react";
import type { ExpenseChoice } from "@/components/transfers/expense-picker";
import type { Purchase } from "@/components/transfers/purchase-labels";
import { householdRequestHeaders } from "@/lib/api/household-header";
import type { recordTransfer } from "@/lib/api/transfers";
import type { TransferReview } from "@/lib/types/transfer";

/** Keep the confirmed request separate from fields that can still be edited or filtered. */
export interface TransferAttempt {
	input: Parameters<typeof recordTransfer>[0];
	file: File | null;
	/** Everything listed when it was reviewed, so its purchases keep the same numbers. */
	purchases: Purchase[];
	review: TransferReview;
}

/** A transfer that is not recorded yet, as far as this tab knows. */
export interface TransferDraft {
	amount: string;
	choice: ExpenseChoice;
	file: File | null;
	/** Set once the person tried to record it. Trying again must use the same key. */
	idempotencyKey: string | null;
	paidOn: string;
	/** An attempt got no answer, so it may already be recorded. */
	unanswered: TransferAttempt | null;
}

/**
 * What the person wrote outlives the form, for Back, Forward, or a link out of the review.
 *
 * It stays in this tab's memory and never reaches browser storage or the address. Reloading,
 * closing the tab, or signing out erases it. Only effects and event handlers write here, so nothing
 * is ever kept on the server.
 */
const drafts = new Map<string, TransferDraft>();

/** The account and household of the page, so that neither can read what another one wrote. */
const draftKey = (recipientId: string) => JSON.stringify([householdRequestHeaders(), recipientId]);

export function readTransferDraft(recipientId: string): TransferDraft | undefined {
	return drafts.get(draftKey(recipientId));
}

/** A settled recipient may no longer appear among the people owed money. */
export function unansweredTransfers(): TransferAttempt[] {
	return Array.from(drafts).flatMap(([key, { unanswered }]) =>
		unanswered && key === draftKey(unanswered.input.paidToParticipantId) ? [unanswered] : [],
	);
}

export function keepTransferDraft(recipientId: string, draft: TransferDraft): void {
	const empty =
		!draft.amount &&
		!draft.paidOn &&
		!draft.file &&
		!draft.idempotencyKey &&
		draft.choice.mode === "oldest" &&
		!draft.choice.order.length;
	if (empty) forgetTransferDraft(recipientId);
	else drafts.set(draftKey(recipientId), draft);
}

export function forgetTransferDraft(recipientId: string): void {
	drafts.delete(draftKey(recipientId));
}

/**
 * Forgets every transfer in progress when the signed-in layout goes away: another household, another
 * account, or no session.
 */
export function TransferDraftScope() {
	useEffect(() => () => drafts.clear(), []);
	return null;
}
