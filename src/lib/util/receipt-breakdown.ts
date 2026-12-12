import type { ExpenseDetail } from "@/lib/types/expense";
import type { AllocatedReceipt } from "@/lib/types/itemization";

export interface ReceiptPerson {
	id: string;
	isViewer: boolean;
	itemCount: number;
	/** The person kept their history but is no longer a member of the household. */
	leftHousehold: boolean;
	name: string;
	totalMinor: number;
}

export interface ReceiptLine {
	/** Stored line amount: after the product's own offers and before the global discount. */
	beforeMinor: number;
	discountMinor: number;
	finalMinor: number;
	id: string;
	label: string;
	shares: { amountMinor: number; person: ReceiptPerson }[];
}

export interface ReceiptBreakdown {
	beforeMinor: number;
	discountMinor: number;
	lines: ReceiptLine[];
	people: ReceiptPerson[];
	/** Lines, discount and allocations add up to the recorded total and to every recorded share. */
	reconciles: boolean;
	totalMinor: number;
}

function sum(amounts: number[]): number {
	return amounts.reduce((total, amount) => total + amount, 0);
}

/**
 * Arranges a stored itemization for display. Every amount comes from the persisted lines, and
 * totals are added up from them so that `reconciles` compares two independent records.
 */
export function buildReceiptBreakdown({
	activeParticipantIds,
	expense,
	itemization,
	viewerParticipantId,
}: {
	activeParticipantIds: ReadonlySet<string>;
	expense: Pick<ExpenseDetail, "amountMinor" | "shares">;
	itemization: AllocatedReceipt;
	viewerParticipantId: string;
}): ReceiptBreakdown {
	const people = expense.shares.map(({ participant }): ReceiptPerson => ({
		id: participant.id,
		isViewer: participant.id === viewerParticipantId,
		itemCount: 0,
		leftHousehold: !activeParticipantIds.has(participant.id),
		name: participant.name,
		totalMinor: 0,
	}));
	const lines = itemization.items.map((item): ReceiptLine => {
		const allocations = new Map(
			item.shareAllocations.map((share) => [share.participantId, share.shareAmountMinor]),
		);
		// Household order, instead of the ID order in which allocations are stored.
		const shares = people.flatMap((person) => {
			const amountMinor = allocations.get(person.id);
			return amountMinor === undefined ? [] : [{ amountMinor, person }];
		});
		for (const { amountMinor, person } of shares) {
			person.itemCount++;
			person.totalMinor += amountMinor;
		}
		return {
			beforeMinor: item.netAmountMinor,
			discountMinor: item.discountMinor,
			finalMinor: item.finalAmountMinor,
			id: item.id,
			label: item.label,
			shares,
		};
	});
	const totalMinor = sum(lines.map((line) => line.finalMinor));
	return {
		beforeMinor: sum(lines.map((line) => line.beforeMinor)),
		discountMinor: itemization.discountMinor,
		lines,
		people,
		reconciles:
			totalMinor === expense.amountMinor &&
			sum(lines.map((line) => line.discountMinor)) === itemization.discountMinor &&
			lines.every(
				(line) =>
					line.beforeMinor - line.discountMinor === line.finalMinor &&
					sum(line.shares.map((share) => share.amountMinor)) === line.finalMinor,
			) &&
			expense.shares.every((share, index) => share.shareAmountMinor === people[index].totalMinor),
		totalMinor,
	};
}
