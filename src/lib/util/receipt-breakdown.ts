import type { ExpenseDetail } from "@/lib/types/expense";
import type { AllocatedReceipt } from "@/lib/types/itemization";
import type { Participant } from "@/lib/types/participant";
import {
	comparableName,
	participantNames,
	withoutDepartureNote,
} from "@/lib/util/participant-names";
import { receiptDiscount } from "@/lib/util/receipt-lines";

export interface ReceiptPerson {
	chargeCount: number;
	id: string;
	isViewer: boolean;
	/** Products and charges the person shares. */
	itemCount: number;
	/** The person kept their history but is no longer a member of the household. */
	leftHousehold: boolean;
	name: string;
	/** For collapsed rows: shorter than a very long name, yet still naming only this person. */
	shortName: string;
	totalMinor: number;
}

export interface ReceiptLine {
	/** Stored line amount: after the product's own offers and before the global discount. */
	beforeMinor: number;
	discountMinor: number;
	finalMinor: number;
	hasMissingShares: boolean;
	id: string;
	isCharge: boolean;
	label: string;
	/** The printed price and the product's own discount, when they were recorded. */
	offer: { discountMinor: number; originalMinor: number } | null;
	shares: { amountMinor: number; person: ReceiptPerson }[];
}

export interface ReceiptBreakdown {
	/** The sum before the global discount can exceed the safe range of a single amount. */
	beforeMinor: bigint;
	chargesMinor: number;
	discountMinor: number;
	/** Products first, then charges. */
	lines: ReceiptLine[];
	payerName: string;
	people: ReceiptPerson[];
	/** Lines, discount and allocations add up to the recorded total and to every recorded share. */
	reconciles: boolean;
	totalMinor: number;
}

function sum(amounts: number[]): number {
	return amounts.reduce((total, amount) => total + amount, 0);
}

/** Names up to this length fit in a collapsed row as they are. */
const LONG_NAME_LENGTH = 24;

/** The fewest leading words of a very long name that nobody else in the purchase shares. */
function shortenName(name: string, otherNames: string[]): string {
	if (name.length <= LONG_NAME_LENGTH) return name;
	const words = name.split(/\s+/);
	for (let count = 1; count < words.length; count++) {
		// "Camila de" is not a name, so never stop at a lowercase particle.
		if (/^\p{Ll}/u.test(words[count - 1])) continue;
		const candidate = words.slice(0, count).join(" ");
		const prefix = `${comparableName(candidate)} `;
		if (otherNames.every((other) => !`${comparableName(other)} `.startsWith(prefix)))
			return candidate;
	}
	return name;
}

/** Keep the payer, shares and lines in the same order as the household's current namesakes. */
export function expenseParticipantNames(
	expense: Pick<ExpenseDetail, "payer" | "shares">,
	activeParticipants: readonly Participant[],
) {
	const people = [expense.payer, ...expense.shares.map(({ participant }) => participant)];
	// Current records replace historical references. The payer may have no share at all.
	return participantNames([
		...people.map((person) => ({ ...person, active: false })),
		...activeParticipants,
	]);
}

/**
 * Arranges a stored itemization for display. Every amount comes from the persisted lines, and
 * totals are added up from them so that `reconciles` compares two independent records.
 */
export function buildReceiptBreakdown({
	activeParticipants,
	expense,
	itemization,
	viewerParticipantId,
}: {
	activeParticipants: readonly Participant[];
	expense: Pick<ExpenseDetail, "amountMinor" | "payer" | "shares">;
	itemization: AllocatedReceipt;
	viewerParticipantId: string;
}): ReceiptBreakdown {
	const activeParticipantIds = new Set(activeParticipants.map(({ id }) => id));
	const displayNames = expenseParticipantNames(expense, activeParticipants);
	const people = expense.shares.map(({ participant }): ReceiptPerson => {
		const name = displayNames.get(participant.id)!;
		const leftHousehold = !activeParticipantIds.has(participant.id);
		return {
			chargeCount: 0,
			id: participant.id,
			isViewer: participant.id === viewerParticipantId,
			itemCount: 0,
			leftHousehold,
			name,
			shortName: leftHousehold
				? `${withoutDepartureNote(name)} (salió)`
				: shortenName(
						name,
						[...displayNames].flatMap(([id, name]) => (id === participant.id ? [] : [name])),
					),
			totalMinor: 0,
		};
	});
	const items = [
		...itemization.items.filter((item) => item.type !== "charge"),
		...itemization.items.filter((item) => item.type === "charge"),
	];
	const lines = items.map((item): ReceiptLine => {
		const isCharge = item.type === "charge";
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
			if (isCharge) person.chargeCount++;
			person.totalMinor += amountMinor;
		}
		return {
			beforeMinor: item.netAmountMinor,
			discountMinor: item.discountMinor,
			finalMinor: item.finalAmountMinor,
			hasMissingShares: !shares.length || shares.length !== item.shareAllocations.length,
			id: item.id,
			isCharge,
			label: item.label,
			offer:
				item.lineDiscountMinor && item.originalAmountMinor !== undefined
					? { discountMinor: item.lineDiscountMinor, originalMinor: item.originalAmountMinor }
					: null,
			shares,
		};
	});
	const totalMinor = sum(lines.map((line) => line.finalMinor));
	const lineDiscounts = sum(lines.map((line) => line.discountMinor));
	const discountMinor = receiptDiscount(itemization);
	return {
		beforeMinor: lines
			.filter((line) => !line.isCharge)
			.reduce((total, line) => total + BigInt(line.beforeMinor), 0n),
		chargesMinor: sum(lines.filter((line) => line.isCharge).map((line) => line.beforeMinor)),
		discountMinor,
		lines,
		payerName: displayNames.get(expense.payer.id)!,
		people,
		reconciles:
			totalMinor === expense.amountMinor &&
			lineDiscounts === discountMinor &&
			lines.every(
				(line) =>
					!line.hasMissingShares &&
					line.beforeMinor - line.discountMinor === line.finalMinor &&
					sum(line.shares.map((share) => share.amountMinor)) === line.finalMinor,
			) &&
			expense.shares.every((share, index) => share.shareAmountMinor === people[index].totalMinor),
		totalMinor,
	};
}
