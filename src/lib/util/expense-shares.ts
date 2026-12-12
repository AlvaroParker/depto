import type { DraftItemization, ExpenseDraftContent } from "@/lib/types/expense-draft";
import { allocateReceipt } from "@/lib/types/itemization";
import { splitAmount } from "@/lib/util/split-amount";

/** Amount by participant ID. */
export type Shares = Record<string, number>;

/** Leftover pesos go to the first people, so the IDs must follow the household's order. */
export function equalShares(amountMinor: number, participantIds: string[]): Shares {
	const amounts =
		amountMinor > 0 && participantIds.length > 0
			? splitAmount(amountMinor, participantIds.length)
			: [];
	return Object.fromEntries(participantIds.map((id, index) => [id, amounts[index] ?? 0]));
}

/** What each person owes from the receipt lines, or nothing while the lines do not add up yet. */
export function receiptShares(
	amountMinor: number,
	participantIds: string[],
	{ discountMinor, items }: DraftItemization,
): Shares {
	try {
		const { shareAllocations } = allocateReceipt({
			amountMinor,
			itemization: {
				discountMinor: discountMinor ?? 0,
				items: items.map((item) => ({ ...item, netAmountMinor: item.netAmountMinor ?? 0 })),
			},
			participantIds,
		});
		return Object.fromEntries(
			shareAllocations.map((share) => [share.participantId, share.shareAmountMinor]),
		);
	} catch {
		return {};
	}
}

/** What each person owes in a draft as it stands. `order` lists people in the household's order. */
export function draftShares(
	{
		amountMinor,
		itemization,
		participantIds,
		shareAllocations,
		splitMode,
	}: Pick<
		ExpenseDraftContent,
		"amountMinor" | "itemization" | "participantIds" | "shareAllocations" | "splitMode"
	>,
	order: string[],
): Shares {
	if (itemization) return receiptShares(amountMinor ?? 0, participantIds, itemization);
	if (splitMode === "equal")
		return equalShares(
			amountMinor ?? 0,
			order.filter((id) => participantIds.includes(id)),
		);
	return Object.fromEntries(
		shareAllocations.map((share) => [share.participantId, share.shareAmountMinor]),
	);
}

/** There is nothing to pay back in a part of $0, so it cannot start as paid. */
export function paidWithoutAmountError(name: string): string {
	return `${name} tiene $0 en esta división. Quita la marca de que ya pagó o cambia el monto.`;
}
