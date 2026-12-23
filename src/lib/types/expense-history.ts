import { z } from "zod";

export type HistoryEntryKind =
	| "corrected"
	| "deleted"
	| "other"
	| "payment"
	| "proof"
	| "registered"
	| "restored"
	| "reversal"
	| "settlement"
	| "share";

/** One old/new value. `before` is null when there was nothing to compare with. */
export interface HistoryChange {
	after: string;
	before: string | null;
	label: string;
	note?: string;
}

/** Everything one person changed in a single operation. */
export interface HistoryEntry {
	actorName: string | null;
	at: string;
	changes: HistoryChange[];
	id: number;
	items: HistoryChange[];
	kind: HistoryEntryKind;
	note?: string;
	title: string;
}

interface DebtPerson {
	id: string;
	name: string;
}

export interface RestorationDebt {
	/** What this expense adds to the debt. */
	addedMinor: number;
	from: DebtPerson;
	/** Everything `from` owes `to` once this expense counts. */
	resultingMinor: number;
	to: DebtPerson;
}

export interface RestorationReview {
	credits?: [string, number][];
	debts: RestorationDebt[];
	expenseTotalMinor: number;
	inactiveParticipants: DebtPerson[];
	payer: DebtPerson & { shareMinor: number | null };
	payments: { from: DebtPerson; amountMinor: number; fullyPaid: boolean }[];
	version: number;
}

export const RestoreExpenseInputSchema = z.object({
	expectedCredits: z.array(z.tuple([z.string(), z.number().int().positive()])).optional(),
	expectedVersion: z.number().int().positive(),
	expectedInactiveParticipantIds: z.array(z.string().min(1)).default([]),
});

export interface RestoreExpenseResponse {
	debts: RestorationDebt[];
	status: "already_active" | "restored";
}
