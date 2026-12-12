import type { ApiError } from "@/lib/types/api";
import type { Participant } from "@/lib/types/participant";

/** One pending share the payer reviews, at the expense version they reviewed it. */
export interface BulkPaymentObligation {
	expenseDate: string;
	expenseId: string;
	expenseVersion: number;
	name: string;
	remainingMinor: number;
	shareId: string;
}

export interface BulkPaymentPreview {
	/**
	 * Identifies exactly these people, obligations, amounts, and versions. A payment is recorded
	 * only while they still match. It is null when nothing is pending.
	 */
	confirmationToken: string | null;
	expenseCount: number;
	/** Newest first, like the debt breakdown. */
	obligations: BulkPaymentObligation[];
	paidToParticipant: Participant;
	totalAmountMinor: number;
}

/** When the debt changed after the review, `preview` holds what must be confirmed instead. */
export interface BulkPaymentError extends ApiError {
	preview?: BulkPaymentPreview;
}

export interface BulkPaymentResponse {
	amountPaidMinor: number;
	paidAt: string;
	paidExpenseCount: number;
	paidToParticipant: Participant;
	proofAttached: boolean;
	/** True when this confirmation had already been recorded and nothing changed now. */
	replayed: boolean;
}
