"use client";

import { createContext, type ReactNode, useContext, useState } from "react";
import type { ExpenseChoice } from "@/components/transfers/expense-picker";
import type { Purchase } from "@/components/transfers/purchase-labels";
import type { recordTransfer } from "@/lib/api/transfers";
import type { TransferError, TransferReview } from "@/lib/types/transfer";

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
	/** The key belongs to a registered transfer. Only an explicit restart can start a new one. */
	conflict?: Pick<TransferError, "message" | "transferId">;
	file: File | null;
	/** Set once the person tried to record it. Trying again must use the same key. */
	idempotencyKey: string | null;
	paidOn: string;
	/** An attempt got no answer, so it may already be recorded. */
	unanswered: TransferAttempt | null;
}

function createDrafts() {
	const drafts = new Map<string, TransferDraft>();
	return {
		read: (recipientId: string) => drafts.get(recipientId),
		forget: (recipientId: string) => drafts.delete(recipientId),
		/** A settled recipient may no longer appear among the people owed money. */
		unanswered: () =>
			Array.from(drafts.values()).flatMap(({ unanswered }) => (unanswered ? [unanswered] : [])),
		keep(recipientId: string, draft: TransferDraft) {
			const empty =
				!draft.amount &&
				!draft.paidOn &&
				!draft.file &&
				!draft.idempotencyKey &&
				!draft.conflict &&
				draft.choice.mode === "oldest" &&
				!draft.choice.order.length;
			if (empty) drafts.delete(recipientId);
			else drafts.set(recipientId, draft);
		},
	};
}

const DraftContext = createContext<ReturnType<typeof createDrafts> | null>(null);

/**
 * The layout is keyed by account and household. Each mount owns its drafts, including any
 * late replies. Back and Forward within the same layout can still recover the original request.
 * Nothing is written to browser storage or shared across server renders.
 */
export function TransferDraftScope({ children }: { children: ReactNode }) {
	const [drafts] = useState(createDrafts);
	return <DraftContext value={drafts}>{children}</DraftContext>;
}

export function useTransferDrafts() {
	const drafts = useContext(DraftContext);
	if (!drafts) throw new Error("Transfer drafts require a signed-in layout.");
	return drafts;
}
