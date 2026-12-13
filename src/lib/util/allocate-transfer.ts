import type { TransferLine } from "@/lib/types/transfer";

/** What one person still owes another for one expense, at the version it was read. */
export type PayableExpense = Pick<
	TransferLine,
	"expenseDate" | "expenseId" | "expenseVersion" | "name" | "shareId"
> & { remainingMinor: number };

/** Spreads an amount over the expenses in order. Returns null if they cannot take all of it. */
export function allocateTransfer(
	expenses: PayableExpense[],
	amountMinor: number,
): TransferLine[] | null {
	const lines: TransferLine[] = [];
	let left = amountMinor;
	for (const expense of expenses) {
		if (left === 0) break;
		const applied = Math.min(expense.remainingMinor, left);
		left -= applied;
		lines.push({
			amountMinor: applied,
			expenseDate: expense.expenseDate,
			expenseId: expense.expenseId,
			expenseVersion: expense.expenseVersion,
			name: expense.name,
			owedMinor: expense.remainingMinor,
			remainingMinor: expense.remainingMinor - applied,
			shareId: expense.shareId,
		});
	}
	return left === 0 ? lines : null;
}
