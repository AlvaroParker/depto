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
	debts: RestorationDebt[];
	expenseTotalMinor: number;
	/** People who left the household but whose debts would count again. */
	inactiveNames: string[];
	version: number;
}

export const RestoreExpenseInputSchema = z.object({
	expectedVersion: z.number().int().positive(),
});

export interface RestoreExpenseResponse {
	debts: RestorationDebt[];
	status: "already_active" | "restored";
}
