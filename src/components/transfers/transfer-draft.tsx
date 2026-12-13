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

/** Keep the destination of a late or conflicting reply, without retaining the upload. */
type Registration = Pick<TransferError, "message" | "transferId"> & { recipientName: string };

/** What this tab can recover for one recipient. */
export interface TransferDraft {
	amount: string;
	choice: ExpenseChoice;
	/** The key belongs to a registered transfer. Only an explicit restart can start a new one. */
	registration?: Registration;
	file: File | null;
	/** Set once the person tried to record it. Trying again must use the same key. */
	idempotencyKey: string | null;
	paidOn: string;
	/** An attempt got no answer, so it may already be recorded. */
	unanswered: TransferAttempt | null;
}

function createDrafts() {
	const drafts = new Map<string, TransferDraft>();
	const listeners = new Set<() => void>();
	let notices: { attempts: TransferAttempt[]; registrations: Registration[] } = {
		attempts: [],
		registrations: [],
	};

	function update(recipientId: string, draft?: TransferDraft) {
		const before = drafts.get(recipientId);
		if (draft) drafts.set(recipientId, draft);
		else drafts.delete(recipientId);
		if (before?.unanswered === draft?.unanswered && before?.registration === draft?.registration)
			return;
		const all = Array.from(drafts.values());
		notices = {
			attempts: all.flatMap(({ unanswered }) => (unanswered ? [unanswered] : [])),
			registrations: all.flatMap(({ registration }) => (registration ? [registration] : [])),
		};
		for (const listener of listeners) listener();
	}

	return {
		read: (recipientId: string) => drafts.get(recipientId),
		forget: (recipientId: string) => update(recipientId),
		notices: () => notices,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		keep(recipientId: string, draft: TransferDraft) {
			const empty =
				!draft.amount &&
				!draft.paidOn &&
				!draft.file &&
				!draft.idempotencyKey &&
				!draft.registration &&
				draft.choice.mode === "oldest" &&
				!draft.choice.order.length;
			update(recipientId, empty ? undefined : draft);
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
