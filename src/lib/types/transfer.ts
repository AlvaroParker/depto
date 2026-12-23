import { z } from "zod";
import type { ApiError } from "@/lib/types/api";
import type { Participant } from "@/lib/types/participant";
import type { PaymentProof } from "@/lib/types/payment-proof";
import {
	RecordReimbursementSchema,
	TransferDateSchema,
	type ExpenseReimbursementSchema,
	type ReimbursementResultSchema,
} from "@/lib/types/reimbursement";

type ExpenseReimbursement = z.infer<typeof ExpenseReimbursementSchema>;

/** On the web, whoever records the transfer states the day it was made in Chile. */
export const RecordTransferSchema = RecordReimbursementSchema.omit({
	confirmedUnappliedMinor: true,
}).extend({
	confirmationToken: z.string().min(1).max(128),
	paidOn: TransferDateSchema,
});

/** A web review checks duplicates for the same day the confirmation will record. */
export const TransferPreviewInputSchema = RecordTransferSchema.pick({
	amountMinor: true,
	expenseIds: true,
	paidOn: true,
	paidToParticipantId: true,
});

export const TransferApplicationInputSchema = RecordReimbursementSchema.pick({ expenseIds: true });
export const ApplyTransferSchema = TransferApplicationInputSchema.extend({
	confirmationToken: z.string().min(1).max(128),
});

/** The balance shown before removing an application, including payments from other transfers. */
export const ReleaseAllocationSchema = z.object({
	remainingMinor: z.number().int().nonnegative(),
});

export const VoidTransferSchema = z.object({
	activeAllocations: z
		.array(
			ReleaseAllocationSchema.extend({
				id: z.number().int().positive(),
				reimbursedMinor: z.number().int().nonnegative(),
			}),
		)
		.max(10_000),
});

export type VoidTransferReview = z.infer<typeof VoidTransferSchema>;

export const TransferListQuerySchema = z.object({
	filter: z.enum(["all", "sent", "received"]).catch("all"),
	page: z.coerce.number().int().min(1).max(100_000).catch(1),
});
export type TransferListQuery = z.infer<typeof TransferListQuerySchema>;

/** One pending share that a transfer would pay, at the expense version the person reviewed. */
export interface TransferLine {
	amountMinor: number;
	expenseDate: string;
	expenseId: string;
	expenseVersion: number;
	name: string;
	/** What the share owes before this payment. */
	owedMinor: number;
	/** What it would still owe afterwards. */
	remainingMinor: number;
	shareId: string;
}

export interface TransferPreview {
	amountMinor: number;
	/** Identifies exactly these people, shares, amounts, and versions. */
	confirmationToken: string;
	kind: "preview";
	lines: TransferLine[];
}

export interface TransferApplicationPreview {
	amountMinor: number;
	/** Null when nothing can be applied. */
	confirmationToken: string | null;
	kind: "preview";
	lines: TransferLine[];
	unappliedAfterMinor: number;
}

export interface TransferAllocation {
	decision?: "credit" | "cancel" | "archive" | null;
	amountMinor: number;
	/** Null when it was applied together with the transfer. */
	appliedAt: string | null;
	expenseId: string;
	expenseName: string;
	/** The expense was deleted. Its money stays reserved in case someone restores it. */
	held: boolean;
	id: number;
	releaseReason: ExpenseReimbursement["releaseReason"];
	releasedAt: string | null;
	releasedByUserId: string | null;
	shareId: string;
}

/** A transfer between two people, everything it was ever applied to, and where its money is now. */
export interface Transfer {
	/** Only visible to the two people who sent or received the linked transfer. */
	redirectId?: string | null;
	redirectedMinor?: number;
	creditMinor?: number;
	allocations: TransferAllocation[];
	/** Documented payment amount, including any portion later cancelled or archived. */
	amountMinor: number;
	/**
	 * Only in older payments that may have covered more than `amountMinor`: what was confirmed, or
	 * null when that is unknown or is not an amount in pesos. The difference is never available.
	 */
	originalAmountMinor?: number | null;
	appliedMinor: number;
	creditorId: string;
	debtorId: string;
	evidence: ExpenseReimbursement["evidence"];
	heldMinor: number;
	id: string;
	/** The day the money moved, only if someone stated it. */
	paidOn: string | null;
	proofs: (PaymentProof & { expenseId: string | null; id: number })[];
	recordedAt: string;
	recordedByUserId: string;
	source: ExpenseReimbursement["source"];
	/** Money that no expense uses. It lowers no debt until someone applies it. */
	unappliedMinor: number;
	/** A linked expense uses another currency, so the transfer cannot be treated as CLP. */
	unsupportedCurrency: boolean;
	voidedAt: string | null;
	voidedByUserId: string | null;
}

/** Someone on either end of a transfer. Former members keep their name and their money. */
export interface TransferPerson {
	id: string;
	/** Whether the person still belongs to the household. */
	member: boolean;
	name: string;
}

/** One row of a person's history. `direction` is theirs. */
export interface TransferSummary {
	/** Amount currently covering an agreement instead of ordinary expense allocations. */
	redirectedMinor?: number;
	creditMinor?: number;
	retiredMinor?: number;
	unsupportedCurrency: boolean;
	amountMinor: number;
	counterparty: TransferPerson;
	direction: "received" | "sent";
	/** How many expenses it pays now, counting deleted ones that hold its money. */
	expenseCount: number;
	/** The first few of them. */
	expenseNames: string[];
	hasProof: boolean;
	heldMinor: number;
	id: string;
	/** As in `Transfer`. */
	originalAmountMinor?: number | null;
	paidOn: string | null;
	recordedAt: string;
	source: ExpenseReimbursement["source"];
	unappliedMinor: number;
	voidedAt: string | null;
}

export interface TransferListPage {
	page: number;
	pageSize: number;
	total: number;
	transfers: TransferSummary[];
}

/** A transfer with the names and current balances that explain what correcting it would do. */
export interface TransferDetail extends Transfer {
	creditor: TransferPerson;
	debtor: TransferPerson;
	/** Each expense it pays now, by share ID, as it stands today. */
	shares: Record<
		string,
		{ expenseDate: string; reimbursedMinor: number; remainingMinor: number; settledMinor?: number }
	>;
	/** Names of everyone who recorded, released, voided, or attached something, by user ID. */
	userNames: Record<string, string>;
}

/** Money already sent to one person that no expense uses, across their transfers. */
export interface UnappliedMoney {
	amountMinor: number;
	/** Oldest first. */
	transferIds: string[];
}

/** A recorded transfer that could be the one being entered. */
export interface SimilarTransfer {
	id: string;
	paidOn: string | null;
	recordedAt: string;
}

/** Everything a person should see before a transfer is recorded. */
export interface TransferReview extends TransferPreview {
	/** Debt in the opposite direction. This transfer does not reduce it. */
	amountDueToMeMinor: number;
	paidToParticipant: Participant;
	/** What the person would still owe the recipient afterwards. */
	remainingDebtMinor: number;
	similar: SimilarTransfer[];
	/** Money from earlier transfers to the same person that should be applied first. */
	unapplied: UnappliedMoney | null;
}

export interface RecordedTransfer {
	payment: z.infer<typeof ReimbursementResultSchema>;
	/** True when this form had already recorded it. Nothing changed now, including its proof. */
	replayed: boolean;
}

export interface ChangedTransfer {
	replayed: boolean;
	transfer: Transfer;
}

export interface TransferError extends ApiError {
	/** What can be paid at most, when the amount exceeds it. */
	availableMinor?: number;
	/** The review to confirm instead, when the debt changed. */
	review?: TransferReview;
	/** The transfer this form already recorded, when the data no longer matches it. */
	transferId?: string;
}
