import type { ExpenseDetail } from "@/lib/types/expense";
import type { AllocatedReceipt } from "@/lib/types/itemization";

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

/** Ignores case and accents, because "José" and "jose" do not tell two people apart. */
function comparable(name: string): string {
	return name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** The fewest leading words of a very long name that nobody else in the purchase shares. */
function shortenName(name: string, otherNames: string[]): string {
	if (name.length <= LONG_NAME_LENGTH) return name;
	const words = name.split(/\s+/);
	for (let count = 1; count < words.length; count++) {
		// "Camila de" is not a name, so never stop at a lowercase particle.
		if (/^\p{Ll}/u.test(words[count - 1])) continue;
		const candidate = words.slice(0, count).join(" ");
		const prefix = `${comparable(candidate)} `;
		if (otherNames.every((other) => !`${comparable(other)} `.startsWith(prefix))) return candidate;
	}
	return name;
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
	expense: Pick<ExpenseDetail, "amountMinor" | "payer" | "shares">;
	itemization: AllocatedReceipt;
	viewerParticipantId: string;
}): ReceiptBreakdown {
	// Two members can have the same display name. Number namesakes in the same
	// household order as the split so all parts of this receipt identify them alike.
	const participants = expense.shares.map(({ participant }) => participant);
	// Someone can advance the purchase without consuming any of it. Include them
	// when distinguishing names, but only actual shares belong in the totals.
	if (!participants.some(({ id }) => id === expense.payer.id)) participants.push(expense.payer);
	const names = participants.map(({ id, name }) => {
		const matches = participants.filter((other) => comparable(other.name) === comparable(name));
		return matches.length > 1
			? `${name} (${matches.findIndex((other) => other.id === id) + 1})`
			: name;
	});
	const people = expense.shares.map(({ participant }, index): ReceiptPerson => ({
		chargeCount: 0,
		id: participant.id,
		isViewer: participant.id === viewerParticipantId,
		itemCount: 0,
		leftHousehold: !activeParticipantIds.has(participant.id),
		name: names[index],
		shortName: shortenName(
			names[index],
			names.filter((_, i) => i !== index),
		),
		totalMinor: 0,
	}));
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
	// Older receipts store the distributed discounts only on the individual products.
	const discountMinor = itemization.discountMinor ?? lineDiscounts;
	return {
		beforeMinor: lines
			.filter((line) => !line.isCharge)
			.reduce((total, line) => total + BigInt(line.beforeMinor), 0n),
		chargesMinor: sum(lines.filter((line) => line.isCharge).map((line) => line.beforeMinor)),
		discountMinor,
		lines,
		payerName: names[participants.findIndex(({ id }) => id === expense.payer.id)],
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
