import type { DraftItem, DraftItemization } from "@/lib/types/expense-draft";
import {
	type AllocatedReceipt,
	allocateReceipt,
	type ItemizationInput,
} from "@/lib/types/itemization";
import { createId } from "@/lib/util/ids";

export const MAX_RECEIPT_LINES = 300;

export function isCharge(item: DraftItem): boolean {
	return item.type === "charge";
}

export function blankLine(charge = false): DraftItem {
	return {
		id: createId(),
		label: "",
		netAmountMinor: null,
		...(charge ? { type: "charge" as const } : {}),
	};
}

/**
 * Names the lines that came without an id, which some API clients send. The same stored receipt
 * always gets the same ids, so two versions of it can still be compared line by line.
 */
export function withLineIds(itemization: DraftItemization): DraftItemization {
	if (itemization.items.every((item) => item.id)) return itemization;
	return {
		...itemization,
		items: itemization.items.map((item, index) =>
			item.id ? item : { ...item, id: `linea-${index + 1}` },
		),
	};
}

/** A recorded receipt as its editor takes it: what was written, without what was calculated. */
export function editableReceipt({ discountMinor, items }: AllocatedReceipt): DraftItemization {
	return {
		discountMinor: discountMinor || null,
		items: items.map((item) => ({
			id: item.id,
			label: item.label,
			netAmountMinor: item.netAmountMinor,
			originalAmountMinor: item.originalAmountMinor,
			lineDiscountMinor: item.lineDiscountMinor,
			type: item.type,
			participantIds: item.participantIds,
		})),
	};
}

/** The printed price: before the line's own discount when it has one. */
export function linePrice(item: DraftItem): number | null {
	return item.lineDiscountMinor == null ? item.netAmountMinor : (item.originalAmountMinor ?? null);
}

/**
 * Sets the printed price and the line's own discount. The original price is stored only next to a
 * discount, so a line without one keeps the shape it has always had.
 */
export function withLineAmounts(
	item: DraftItem,
	price: number | null,
	discount: number | null,
): DraftItem {
	if (!discount)
		return {
			...item,
			lineDiscountMinor: undefined,
			netAmountMinor: price,
			originalAmountMinor: undefined,
		};
	return {
		...item,
		lineDiscountMinor: discount,
		netAmountMinor: price === null || discount > price ? null : price - discount,
		originalAmountMinor: price,
	};
}

/** A line nobody has written on yet. It is never saved or counted. */
export function isBlankLine(item: DraftItem): boolean {
	return !item.label.trim() && linePrice(item) === null && item.lineDiscountMinor == null;
}

export type LineProblem = "discount" | "label" | "people" | "price";

export const LINE_PROBLEM_MESSAGES: Record<LineProblem, string> = {
	discount: "el descuento supera el precio",
	label: "falta el nombre",
	people: "elige al menos a una persona",
	price: "falta el precio",
};

export function describeProblems(problems: LineProblem[]): string {
	const text = problems.map((problem) => LINE_PROBLEM_MESSAGES[problem]).join(", ");
	return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

export function lineProblems(item: DraftItem): LineProblem[] {
	const price = linePrice(item);
	const overDiscounted =
		price !== null && item.lineDiscountMinor != null && item.lineDiscountMinor > price;
	return [
		...(item.label.trim() ? [] : (["label"] as const)),
		...(overDiscounted
			? (["discount"] as const)
			: item.netAmountMinor === null
				? (["price"] as const)
				: []),
		...(item.participantIds?.length === 0 ? (["people"] as const) : []),
	];
}

/** Why these lines cannot become an expense yet, whatever the total says. */
export function itemizationProblem({ items }: DraftItemization): string | null {
	const written = items.filter((item) => !isBlankLine(item));
	if (written.length === 0) return "Agrega al menos una línea de la boleta o elige otra división.";
	const unfinished = written.filter((item) => lineProblems(item).length > 0);
	if (unfinished.length === 0) return null;
	const [line] = unfinished;
	const problem = describeProblems(lineProblems(line));
	if (unfinished.length > 1)
		return `Hay ${unfinished.length} líneas de la boleta sin terminar. La primera: ${problem}`;
	return `${line.label.trim() ? `«${line.label.trim()}»` : "Una línea sin nombre"}: ${problem}`;
}

/** The finished lines as the expense engine takes them. Call it once they have no problems. */
export function toItemizationInput({
	discountMinor,
	items,
}: DraftItemization): ItemizationInput["itemization"] {
	return {
		discountMinor: discountMinor ?? 0,
		items: items
			.filter((item) => !isBlankLine(item))
			.map(({ lineDiscountMinor, netAmountMinor, originalAmountMinor, ...item }) => ({
				...item,
				netAmountMinor: netAmountMinor!,
				...(lineDiscountMinor == null ? {} : { lineDiscountMinor }),
				...(originalAmountMinor == null ? {} : { originalAmountMinor }),
			})),
	};
}

export interface ReceiptTotals {
	chargesMinor: number;
	/** The whole-receipt discount is larger than the products it applies to. */
	discountExceedsProducts: boolean;
	discountMinor: number;
	lineDiscountsMinor: number;
	/** Products at their printed price. */
	productsMinor: number;
	/** What each person would owe for the lines written so far. */
	shares: Record<string, number>;
	sumMinor: number;
}

/** Adds up the lines as they are being written, with the same engine that records the expense. */
export function sumReceipt(
	{ discountMinor, items }: DraftItemization,
	participantIds: string[],
): ReceiptTotals {
	const discount = discountMinor ?? 0;
	const lines = items
		.filter((item) => !isBlankLine(item))
		.map((item) => ({ ...item, netAmountMinor: item.netAmountMinor ?? 0 }));
	const add = (amounts: number[]) => amounts.reduce((sum, amount) => sum + amount, 0);
	const products = lines.filter((item) => !isCharge(item));
	const productsNet = add(products.map((item) => item.netAmountMinor));
	const chargesMinor = add(lines.filter(isCharge).map((item) => item.netAmountMinor));
	const discountExceedsProducts = discount > productsNet;

	// Lines that nobody shares yet still count for the total, but belong to no one.
	const shared = lines.filter((item) => (item.participantIds ?? participantIds).length > 0);
	const applied = discountExceedsProducts ? 0 : discount;
	let shares: Record<string, number> = {};
	try {
		const { shareAllocations } = allocateReceipt({
			amountMinor: add(shared.map((item) => item.netAmountMinor)) - applied,
			itemization: {
				discountMinor: applied,
				items: shared.map(({ id, label, netAmountMinor, participantIds: people, type }) => ({
					id,
					label,
					netAmountMinor,
					participantIds: people,
					type,
				})),
			},
			participantIds,
		});
		shares = Object.fromEntries(
			shareAllocations.map((share) => [share.participantId, share.shareAmountMinor]),
		);
	} catch {
		// Nothing to divide yet.
	}
	return {
		chargesMinor,
		discountExceedsProducts,
		discountMinor: discount,
		lineDiscountsMinor: add(
			products.map((item) => (item.lineDiscountMinor == null ? 0 : item.lineDiscountMinor)),
		),
		productsMinor: add(products.map((item) => linePrice(item) ?? 0)),
		shares,
		sumMinor: productsNet + chargesMinor - discount,
	};
}

function sameLine(a: DraftItem, b: DraftItem): boolean {
	const values = (item: DraftItem) =>
		JSON.stringify([
			item.label,
			item.netAmountMinor,
			item.originalAmountMinor ?? null,
			item.lineDiscountMinor ?? null,
			isCharge(item),
			item.participantIds ?? null,
		]);
	return values(a) === values(b);
}

/**
 * Puts two people's edits to the same receipt together, line by line. When both changed a line,
 * `mine` wins. A line one person removed stays if the other one changed it.
 */
export function mergeItemization(
	base: DraftItemization | null,
	mine: DraftItemization | null,
	theirs: DraftItemization | null,
): DraftItemization | null {
	if (!base || !mine || !theirs) return mine;
	const byId = (items: DraftItem[]) => new Map(items.map((item) => [item.id, item]));
	const before = byId(base.items);
	const own = byId(mine.items);
	const latest = withLineIds(theirs);
	const current = byId(latest.items);
	return {
		discountMinor:
			mine.discountMinor === base.discountMinor ? latest.discountMinor : mine.discountMinor,
		items: [
			...latest.items.flatMap((item) => {
				const original = before.get(item.id);
				const edited = own.get(item.id);
				if (!original) return [item];
				if (!edited) return sameLine(item, original) ? [] : [item];
				return [sameLine(edited, original) ? item : edited];
			}),
			...mine.items.filter((item) => {
				const original = before.get(item.id);
				return !current.has(item.id) && (!original || !sameLine(item, original));
			}),
		],
	};
}
