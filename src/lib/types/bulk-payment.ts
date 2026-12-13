import type { ApiError } from "@/lib/types/api";
import type { Participant } from "@/lib/types/participant";
import type { ReimbursementEvidence } from "@/lib/types/reimbursement";
import type { UnappliedMoney } from "@/lib/types/transfer";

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
	/** Reciprocal debt at review time. Not part of the amount being confirmed. */
	amountDueToMeMinor: number;
	/**
	 * Identifies exactly these people, obligations, amounts, versions, and `unapplied` money. A
	 * payment is recorded only while they still match. It is null when nothing is pending.
	 */
	confirmationToken: string | null;
	expenseCount: number;
	/** Newest first, like the debt breakdown. */
	obligations: BulkPaymentObligation[];
	paidToParticipant: Participant;
	totalAmountMinor: number;
	/** Money already sent to this person that pays nothing. This payment would not use it. */
	unapplied: UnappliedMoney | null;
}

/** When the debt changed after the review, `preview` holds what must be confirmed instead. */
export interface BulkPaymentError extends ApiError {
	preview?: BulkPaymentPreview;
}

export interface BulkPaymentResponse {
	/** What was confirmed originally, with `paidExpenseCount`. It never changes. */
	amountPaidMinor: number;
	/** The part of `recordedMinor` that pays active expenses now. */
	appliedMinor: number;
	/**
	 * `reconstructed_unverified` means that part of an older payment was reopened or recalculated
	 * before the transfer ledger existed. Nothing says what became of that part.
	 */
	evidence: ReimbursementEvidence;
	/** The part of `recordedMinor` that deleted expenses keep in case someone restores them. */
	heldMinor: number;
	paidAt: string;
	paidExpenseCount: number;
	paidToParticipant: Participant;
	/** Whether the original submission included a proof, even if a share's file changed later. */
	proofAttached: boolean;
	/** What Depto can account for. Less than `amountPaidMinor` only when the evidence is unverified. */
	recordedMinor: number;
	/** True when this confirmation had already been recorded and nothing changed now. */
	replayed: boolean;
	/** The part of `recordedMinor` that no expense uses, after it was reopened or recalculated. */
	unappliedMinor: number;
	/**
	 * True when an older confirmation may have added up more than one currency. Do not
	 * interpret its amounts as pesos. The transfer detail shows the documented allocations.
	 */
	unsupportedCurrency?: boolean;
	/** When the payment was voided because the transfer never happened. */
	voidedAt: string | null;
}
