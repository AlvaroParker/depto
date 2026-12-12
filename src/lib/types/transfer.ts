import type { z } from "zod";
import type { PaymentProof } from "@/lib/types/payment-proof";
import type { ExpenseReimbursementSchema } from "@/lib/types/reimbursement";

type ExpenseReimbursement = z.infer<typeof ExpenseReimbursementSchema>;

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
	allocations: TransferAllocation[];
	amountMinor: number;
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
	voidedAt: string | null;
	voidedByUserId: string | null;
}
