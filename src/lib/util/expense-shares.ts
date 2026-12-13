import type { DraftItemization, ExpenseDraftContent } from "@/lib/types/expense-draft";
import {
	divisionKey,
	isBlankLine,
	receiptReadyForPayment,
	sumReceipt,
} from "@/lib/util/receipt-lines";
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
	itemization: DraftItemization,
): Shares {
	const totals = sumReceipt(itemization, participantIds);
	return receiptReadyForPayment(totals, amountMinor) ? totals.shares : {};
}

/** Older drafts can contain several answers for one person. None takes precedence. */
export function amountsByPerson({
	shareAllocations,
}: Pick<ExpenseDraftContent, "shareAllocations">) {
	const amounts = new Map<string, number[]>();
	for (const { participantId, shareAmountMinor } of shareAllocations) {
		const values = amounts.get(participantId) ?? [];
		values.push(shareAmountMinor);
		amounts.set(participantId, values);
	}
	return amounts;
}

export function manualAmounts(content: Pick<ExpenseDraftContent, "shareAllocations">): Shares {
	return Object.fromEntries(
		[...amountsByPerson(content)].flatMap(([id, values]) =>
			values.length === 1 ? [[id, values[0]]] : [],
		),
	);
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
	return manualAmounts({
		shareAllocations: shareAllocations.filter((share) =>
			participantIds.includes(share.participantId),
		),
	});
}

/** What decides how much each person owes, and to whom. */
export const DEBT_FIELDS = [
	"amountMinor",
	"paidByParticipantId",
	"participantIds",
	"itemization",
	"splitMode",
	"shareAllocations",
] as const satisfies (keyof ExpenseDraftContent)[];

type Debt = Pick<ExpenseDraftContent, (typeof DEBT_FIELDS)[number]>;

/** A payment mark that no longer describes what it was made for. */
export interface UnsettledMark {
	participantId: string;
	/** `null` while that division cannot be calculated yet. */
	previousAmountMinor: number | null;
	nextAmountMinor: number | null;
}

/**
 * The people marked as paid whose part or payer is different in `next`. "Ya pagó" says that someone
 * paid their part, as it was, to whoever paid the expense. Receipt lines can move that part without
 * anyone looking at it, so there a mark never follows the new amount by itself. A division without
 * lines, before and after, keeps its marks.
 */
export function unsettledMarks(
	current: Debt & Pick<ExpenseDraftContent, "initialPaidParticipantIds">,
	next: Debt,
	order: string[],
): UnsettledMark[] {
	if (!current.itemization && !next.itemization) return [];
	return changedObligations(current, next, current.initialPaidParticipantIds, order);
}

/** A reviewed payment belongs to an amount and a creditor, even on a plain split. */
export function changedObligations(
	current: Debt,
	next: Debt,
	participantIds: string[],
	order: string[],
): UnsettledMark[] {
	if (!participantIds.length) return [];
	const payerChanged = current.paidByParticipantId !== next.paidByParticipantId;
	const [previousAmount, nextAmount] = [current, next].map((content) => {
		const shares = draftShares(content, order);
		// A missing or ambiguous manual amount is not a confirmed zero.
		const manual = !content.itemization && content.splitMode !== "equal";
		const resolved = content.itemization
			? Object.keys(shares).length > 0
			: Boolean(content.amountMinor);
		return (id: string) => (manual ? (shares[id] ?? null) : resolved ? (shares[id] ?? 0) : null);
	});
	const key = ({ amountMinor, itemization, participantIds }: Debt) =>
		itemization &&
		divisionKey({
			amountMinor: amountMinor ?? 0,
			itemization: {
				...itemization,
				items: itemization.items.filter((item) => !isBlankLine(item)),
			},
			participantIds,
		});
	const sameLines = key(current) === key(next);
	return participantIds.flatMap((participantId) => {
		const previousAmountMinor = previousAmount(participantId);
		const nextAmountMinor = nextAmount(participantId);
		// Parts that cannot be calculated are the same only when what decides them is.
		const samePart =
			previousAmountMinor === nextAmountMinor && (previousAmountMinor !== null || sameLines);
		return samePart && !payerChanged
			? []
			: [{ nextAmountMinor, participantId, previousAmountMinor }];
	});
}

/** There is nothing to pay back in a part of $0, so it cannot start as paid. */
export function paidWithoutAmountError(name: string): string {
	return `${name} tiene $0 en esta división. Quita la marca de que ya pagó o cambia el monto.`;
}
