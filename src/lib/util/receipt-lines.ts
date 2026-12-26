import type { ExpenseDetail } from "@/lib/types/expense";
import type { DraftItem, DraftItemization } from "@/lib/types/expense-draft";
import type { RevisitedFields } from "@/lib/types/expense-review";
import {
	type AllocatedReceipt,
	allocateReceipt,
	type ItemizationInput,
} from "@/lib/types/itemization";
import {
	compactProduct,
	PRODUCT_PARTS,
	productIssues,
	productPart,
	type ProductPart,
	sameProduct,
	withProductPart,
} from "@/lib/types/product";
import { formatMoney } from "@/lib/util/format";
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

/**
 * The discount for the whole receipt. Older receipts only say how much of it each product took. A
 * recorded $0 is an answer, even when the products say something else.
 */
export function receiptDiscount(
	receipt: Pick<AllocatedReceipt, "items"> & { discountMinor?: number },
): number {
	return receipt.discountMinor ?? receipt.items.reduce((sum, item) => sum + item.discountMinor, 0);
}

/** A recorded receipt as its editor takes it: what was written, without what was calculated. */
export function editableReceipt(receipt: AllocatedReceipt): DraftItemization {
	return {
		discountMinor: receiptDiscount(receipt) || null,
		items: receipt.items.map((item) => ({
			id: item.id,
			label: item.label,
			netAmountMinor: item.netAmountMinor,
			originalAmountMinor: item.originalAmountMinor,
			lineDiscountMinor: item.lineDiscountMinor,
			type: item.type,
			product: item.product,
			participantIds: item.participantIds,
		})),
	};
}

/**
 * Everything that decides who owes what, to tell whether a correction changes it. The name of a
 * product does not count, and neither does the order in which its people were chosen.
 */
export function divisionKey({
	amountMinor,
	itemization: { discountMinor, items },
	participantIds,
}: {
	amountMinor: number;
	itemization: {
		discountMinor?: number | null;
		items: Pick<DraftItem, "netAmountMinor" | "participantIds" | "type">[];
	};
	participantIds: string[];
}): string {
	// A default recipient who is not on any line has a zero share. Adding or removing
	// that ledger row changes neither the division nor the ownership of a rounding peso.
	return JSON.stringify([
		amountMinor,
		discountMinor ?? 0,
		items.map((item) => [
			item.netAmountMinor,
			item.type === "charge",
			[...(item.participantIds ?? participantIds)].sort(),
		]),
	]);
}

/**
 * Allocates corrected lines. An older receipt may have rounded its last peso another way, so
 * renaming a product keeps the recorded shares, and the payments made for them.
 */
export function reviseReceipt(
	input: ItemizationInput,
	recorded: Pick<ExpenseDetail, "amountMinor" | "itemization" | "shares">,
): ReturnType<typeof allocateReceipt> {
	const receipt = allocateReceipt(input);
	const { amountMinor, itemization: stored, shares } = recorded;
	if (!stored) return receipt;
	const division = divisionKey({
		amountMinor,
		itemization: { discountMinor: receiptDiscount(stored), items: stored.items },
		participantIds: stored.defaultParticipantIds ?? shares.map((share) => share.participant.id),
	});
	if (divisionKey(input) !== division) return receipt;
	const amounts = new Map(shares.map((share) => [share.participant.id, share.shareAmountMinor]));
	return {
		itemization: {
			...receipt.itemization,
			items: receipt.itemization.items.map((item, index) => {
				const { discountMinor, finalAmountMinor, shareAllocations } = stored.items[index];
				return { ...item, discountMinor, finalAmountMinor, shareAllocations };
			}),
		},
		shareAllocations: receipt.shareAllocations.map(({ participantId, shareAmountMinor }) => ({
			participantId,
			shareAmountMinor: amounts.get(participantId) ?? shareAmountMinor,
		})),
	};
}

/** The printed price: before the line's own discount when it has one. */
export function linePrice(item: DraftItem): number | null {
	// An omitted printed price is normal on an undiscounted line. An explicitly
	// cleared price stays blank even when we have an independently reported net.
	if (item.originalAmountMinor !== undefined) return item.originalAmountMinor;
	return item.lineDiscountMinor == null ? item.netAmountMinor : null;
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
	// The printed price and discount can arrive separately from the reported net.
	// Keep that net until both inputs give a usable replacement, including a zero discount.
	const missingDiscount =
		item.originalAmountMinor !== undefined && item.lineDiscountMinor == null && discount === null;
	const reportedNet = item.netAmountMinor !== null && unfinishedDiscount(item);
	if (missingDiscount || (reportedNet && (price === null || discount === null || price < discount)))
		return { ...item, originalAmountMinor: price, lineDiscountMinor: discount };
	// A known zero is redundant only once there is a price to store as the net.
	if (discount === null || (discount === 0 && price !== null))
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

export const RECEIPT_DISCOUNT_ID = "receipt-discount";

export const PRODUCT_AMOUNTS = ["quantity", "unitPrice", "size", "count"] as const;
type LineAmount = "discount" | "price" | (typeof PRODUCT_AMOUNTS)[number];

/** The field where an amount of the receipt is written, which also names its unreadable text. */
export function amountFieldId(lineId: string, amount: LineAmount): string {
	return `${amount}-${lineId}`;
}

/**
 * Preserve the original text of ambiguous measurements and prices by field ID. The receipt
 * holds no amount for them, so they must be corrected before anything is saved.
 */
export type UnreadableAmounts = Readonly<Record<string, string | undefined>>;

export function firstUnreadableDetail(lineId: string, unreadable: UnreadableAmounts) {
	return PRODUCT_AMOUNTS.find((key) => unreadable[amountFieldId(lineId, key)] !== undefined);
}

/** Include all invalid inputs for saving, but only prices and discounts for payment amounts. */
export function unreadableFields(
	{ items }: DraftItemization,
	unreadable: UnreadableAmounts,
	scope: "all" | "money" = "all",
): string[] {
	const lines = [...items.filter((item) => !isCharge(item)), ...items.filter(isCharge)];
	return [
		...lines.flatMap((line) => [
			amountFieldId(line.id!, "price"),
			amountFieldId(line.id!, "discount"),
			...(scope === "money" || isCharge(line)
				? []
				: PRODUCT_AMOUNTS.map((key) => amountFieldId(line.id!, key))),
		]),
		RECEIPT_DISCOUNT_ID,
	].filter((field) => unreadable[field] !== undefined);
}

/** A line nobody has written on yet. It is never saved or counted. */
export function isBlankLine(item: DraftItem, unreadable: UnreadableAmounts = {}): boolean {
	return (
		!item.label.trim() &&
		item.participantIds === undefined &&
		item.originalAmountMinor == null &&
		item.netAmountMinor === null &&
		item.lineDiscountMinor == null &&
		!compactProduct(item.product) &&
		unreadable[amountFieldId(item.id!, "price")] === undefined &&
		unreadable[amountFieldId(item.id!, "discount")] === undefined &&
		(isCharge(item) || !firstUnreadableDetail(item.id!, unreadable))
	);
}

export type LineProblem = "discount" | "label" | "people" | "price" | "product";

const LINE_PROBLEM_MESSAGES: Record<LineProblem, string> = {
	discount: "el descuento supera el precio",
	label: "falta el nombre",
	people: "elige al menos a una persona",
	price: "falta el precio",
	product: "revisa los detalles del producto",
};

const UNREADABLE_MESSAGES: Partial<Record<LineProblem, string>> = {
	discount: "escribe el descuento en pesos enteros, como 1.290",
	price: "escribe el precio en pesos enteros, como 1.290",
	product: "escribe el precio impreso en pesos enteros, como 1.290",
};

export function describeProblems(item: DraftItem, unreadable: UnreadableAmounts = {}): string {
	const text = lineProblems(item, unreadable)
		.map((problem) => {
			if (problem === "product" && isCharge(item))
				return "los cargos no llevan detalles de producto";
			const amount = problem === "product" ? firstUnreadableDetail(item.id!, unreadable) : problem;
			if (
				(amount === "price" || amount === "discount" || amount === "unitPrice") &&
				unreadable[amountFieldId(item.id!, amount)] !== undefined
			)
				return UNREADABLE_MESSAGES[problem];
			if (problem === "discount" && item.originalAmountMinor != null) {
				if (item.lineDiscountMinor == null)
					return "falta el descuento. Si no hubo oferta, escribe 0";
				if (item.lineDiscountMinor <= item.originalAmountMinor)
					return "revisa el precio y el descuento para calcular el importe de la línea";
			}
			return LINE_PROBLEM_MESSAGES[problem];
		})
		.join(", ");
	const reported =
		item.netAmountMinor != null &&
		(item.originalAmountMinor !== undefined || item.lineDiscountMinor != null)
			? ` Neto informado de ${formatMoney(item.netAmountMinor)}.`
			: "";
	return `${text.charAt(0).toUpperCase()}${text.slice(1)}.${reported}`;
}

/** A draft can hold each of these three amounts independently. */
export function unfinishedDiscount(item: DraftItem): boolean {
	const { originalAmountMinor, lineDiscountMinor, netAmountMinor } = item;
	if (originalAmountMinor == null)
		return lineDiscountMinor != null || (originalAmountMinor === null && netAmountMinor !== null);
	return lineDiscountMinor == null || originalAmountMinor - lineDiscountMinor !== netAmountMinor;
}

export function lineProblems(item: DraftItem, unreadable: UnreadableAmounts = {}): LineProblem[] {
	const price = linePrice(item);
	const unreadableDiscount = unreadable[amountFieldId(item.id!, "discount")] !== undefined;
	const inconsistentDiscount = item.originalAmountMinor != null && unfinishedDiscount(item);
	const product = compactProduct(item.product);
	const invalidProduct = isCharge(item)
		? Boolean(product)
		: firstUnreadableDetail(item.id!, unreadable) !== undefined ||
			(product && productIssues(product).length > 0);
	return [
		...(item.label.trim() ? [] : (["label"] as const)),
		...(price === null ? (["price"] as const) : []),
		...(inconsistentDiscount || unreadableDiscount ? (["discount"] as const) : []),
		...(item.participantIds?.length === 0 ? (["people"] as const) : []),
		...(invalidProduct ? (["product"] as const) : []),
	];
}

/** Why these lines cannot become an expense yet, whatever the total says. */
export function itemizationProblem({ items }: DraftItemization): string | null {
	const written = items.filter((item) => !isBlankLine(item));
	if (written.length === 0) return "Agrega al menos una línea de la boleta o elige otra división.";
	const unfinished = written.filter((item) => lineProblems(item).length > 0);
	if (unfinished.length === 0) return null;
	const [line] = unfinished;
	const problem = describeProblems(line);
	if (unfinished.length > 1)
		return `Hay ${unfinished.length} líneas de la boleta sin terminar. La primera: ${problem}`;
	return `${line.label.trim() ? `«${line.label.trim()}»` : "Una línea sin nombre"}: ${problem}`;
}

/**
 * The finished lines as the expense engine takes them. Call it once they have no problems. Product
 * details go as `null` when there are none: leaving them out would keep the ones already stored.
 */
export function toItemizationInput({
	discountMinor,
	items,
}: DraftItemization): ItemizationInput["itemization"] {
	return {
		discountMinor: discountMinor ?? 0,
		items: items
			.filter((item) => !isBlankLine(item))
			.map(({ lineDiscountMinor, netAmountMinor, originalAmountMinor, product, ...item }) => ({
				...item,
				netAmountMinor: netAmountMinor!,
				product: item.type === "charge" ? null : (compactProduct(product) ?? null),
				...(lineDiscountMinor == null ? {} : { lineDiscountMinor }),
				...(originalAmountMinor == null ? {} : { originalAmountMinor }),
			})),
	};
}

export interface ReceiptTotals {
	chargesMinor: bigint;
	/** The whole-receipt discount is larger than the products it applies to. */
	discountExceedsProducts: boolean;
	discountMinor: number;
	lineDiscountsMinor: bigint;
	/** Products at their printed price. */
	productsMinor: bigint;
	/** What each person would owe for the lines written so far. */
	shares: Record<string, number>;
	/** Every priced line participates in this division, including the global discount. */
	sharesComplete: boolean;
	sumMinor: bigint;
	exceedsLimit: boolean;
}

/** Adds up the lines as they are being written, with the same engine that records the expense. */
export function sumReceipt(
	{ discountMinor, items }: DraftItemization,
	participantIds: string[],
): ReceiptTotals {
	const discount = discountMinor ?? 0;
	const written = items.filter((item) => !isBlankLine(item));
	const lines = written.map((item) => ({ ...item, netAmountMinor: item.netAmountMinor ?? 0 }));
	// Only individual inputs and the final expense have to fit in a safe integer.
	// A discount can bring a larger subtotal back within that limit.
	const add = (amounts: number[]) => amounts.reduce((sum, amount) => sum + BigInt(amount), 0n);
	const products = lines.filter((item) => !isCharge(item));
	const productsNet = add(products.map((item) => item.netAmountMinor));
	const chargesMinor = add(lines.filter(isCharge).map((item) => item.netAmountMinor));
	const discountExceedsProducts = discount > productsNet;
	const sumMinor = productsNet + chargesMinor - BigInt(discount);
	const exceedsLimit = sumMinor > Number.MAX_SAFE_INTEGER;

	// Lines that nobody shares yet still count for the total, but belong to no one.
	const shared = lines.filter((item) => (item.participantIds ?? participantIds).length > 0);
	const applied = discountExceedsProducts ? 0 : discount;
	const sharedTotal = add(shared.map((item) => item.netAmountMinor)) - BigInt(applied);
	let shares: Record<string, number> = {};
	if (sharedTotal > 0n && sharedTotal <= Number.MAX_SAFE_INTEGER) {
		try {
			const { shareAllocations } = allocateReceipt({
				amountMinor: Number(sharedTotal),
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
			// Unfinished lines can still be missing recipients for a global discount.
		}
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
		sharesComplete:
			!discountExceedsProducts &&
			shared.length === written.length &&
			Object.keys(shares).length > 0 &&
			written.every((item) => item.netAmountMinor !== null && !unfinishedDiscount(item)),
		sumMinor,
		exceedsLimit,
	};
}

/** An unassigned product can absorb a discount and change even an apparently complete share. */
export function receiptReadyForPayment(totals: ReceiptTotals, amountMinor: number) {
	return totals.sharesComplete && totals.sumMinor === BigInt(amountMinor);
}

/** A line to take from one version: all of it, only what divides the expense, or one detail. */
export interface ReceiptLineChoice {
	lineId: string;
	part?: "amounts" | ProductPart;
}

/**
 * Follow the line numbers shown in the comparison. Restored lines get their original place,
 * followed by new lines in the saved receipt and finally the ones added locally.
 */
export function mergeReceiptLines<Line extends Pick<DraftItem, "id" | "product" | "type">>(
	mine: Line[],
	theirs: Line[],
	chosen: Set<string> | ReceiptLineChoice[],
	order?: Iterable<string>,
): Line[] {
	const own = new Map(mine.map((item) => [item.id, item]));
	const saved = new Map(theirs.map((item) => [item.id, item]));
	const choices: ReceiptLineChoice[] =
		chosen instanceof Set ? [...chosen].map((lineId) => ({ lineId })) : chosen;
	for (const { lineId, part } of choices) {
		const item = own.get(lineId);
		const latest = saved.get(lineId);
		if (!part || part === "amounts") {
			if (!item) saved.delete(lineId);
			else if (!part || !latest || item.type === "charge") saved.set(lineId, item);
			else saved.set(lineId, { ...item, product: latest.product });
		} else if (item && latest && latest.type !== "charge") {
			// A detail alone cannot bring back a deleted line or turn a charge into a product.
			saved.set(lineId, {
				...latest,
				product: withProductPart(latest.product, item.product, part),
			});
		}
	}
	const merged: Line[] = [];
	const ids = order ?? new Set([...theirs, ...mine].map((item) => item.id));
	for (const id of ids) {
		const item = saved.get(id);
		if (item) merged.push(item);
	}
	return merged;
}

/** One version of a receipt: its lines and who shares the ones without their own people. */
export type ReceiptVersion = Pick<ItemizationInput, "itemization" | "participantIds">;

/** A recorded receipt as a correction sends it, or null when no lines decide the split. */
export function receiptVersion({
	itemization,
	shares,
}: Pick<ExpenseDetail, "itemization" | "shares">): ReceiptVersion | null {
	if (!itemization) return null;
	return {
		itemization: toItemizationInput(editableReceipt(itemization)),
		participantIds:
			itemization.defaultParticipantIds ?? shares.map((share) => share.participant.id),
	};
}

type ReceiptEdits = Pick<RevisitedFields, "lineIds" | "discount" | "participants" | "productParts">;

/** Include earlier edits whose save might have gone through, even if now undone in the editor. */
export function receiptEdits(
	opened: ReceiptVersion,
	mine: ReceiptVersion,
	prior?: ReceiptEdits,
): ReceiptEdits {
	const people = (ids: string[] | undefined) => (ids ? [...ids].sort() : null);
	const lines = ({ itemization }: ReceiptVersion) =>
		new Map(
			itemization.items.map((item) => [
				item.id,
				JSON.stringify([
					item.label,
					item.netAmountMinor,
					item.lineDiscountMinor ?? 0,
					item.type === "charge",
					people(item.participantIds),
				]),
			]),
		);
	const original = lines(opened);
	const edited = lines(mine);
	const changed = new Set(prior?.lineIds);
	for (const id of new Set([...original.keys(), ...edited.keys()])) {
		if (id && original.get(id) !== edited.get(id)) changed.add(id);
	}
	// Keep a product edit out of lineIds. Retrying it must not restore an earlier price or split.
	const products = new Map(opened.itemization.items.map((item) => [item.id, item.product]));
	const productParts = [...(prior?.productParts ?? [])];
	for (const { id, product } of mine.itemization.items) {
		if (!id || product === undefined) continue;
		const before = products.get(id);
		if (sameProduct(before, product)) continue;
		for (const part of PRODUCT_PARTS) {
			if (sameProduct(productPart(before, part), productPart(product, part))) continue;
			if (!productParts.some((edit) => edit.lineId === id && edit.part === part))
				productParts.push({ lineId: id, part });
		}
	}
	return {
		discount:
			Boolean(prior?.discount) ||
			(mine.itemization.discountMinor ?? 0) !== (opened.itemization.discountMinor ?? 0),
		lineIds: [...changed],
		...(productParts.length ? { productParts } : {}),
		participants:
			Boolean(prior?.participants) ||
			JSON.stringify(people(mine.participantIds)) !== JSON.stringify(people(opened.participantIds)),
	};
}

/**
 * Puts someone's receipt edits on top of the stored receipt. Only the lines, the discount, and the
 * people they changed since they opened it are applied, so everyone else's corrections stay. Where
 * both changed the same one, theirs is replaced, which the review must show before saving.
 */
export function applyReceiptEdits(
	opened: ReceiptVersion,
	mine: ReceiptVersion,
	stored: ReceiptVersion,
	prior?: ReceiptEdits,
): ReceiptVersion & { amountMinor: number } {
	const edits = receiptEdits(opened, mine, prior);
	const changed = new Set(edits.lineIds);
	// The saved order breaks rounding ties. Restore a deleted line before its next
	// surviving neighbour, and append genuinely new products after the saved ones.
	const order = stored.itemization.items.flatMap(({ id }) => (id ? [id] : []));
	const original = opened.itemization.items.map(({ id }) => id);
	for (const { id } of mine.itemization.items) {
		if (!id || !changed.has(id) || order.includes(id)) continue;
		const was = original.indexOf(id);
		const next =
			was < 0 ? undefined : original.slice(was + 1).find((key) => key && order.includes(key));
		order.splice(next ? order.indexOf(next) : order.length, 0, id);
	}
	const products = new Map(opened.itemization.items.map((item) => [item.id, item.product]));
	// A correction can omit unchanged details. Use the opened value if restoring a deleted line
	// or undoing a product edit whose response was lost.
	const own = mine.itemization.items.map((item) =>
		item.product === undefined && item.type !== "charge"
			? { ...item, product: products.get(item.id) }
			: item,
	);
	const choices: ReceiptLineChoice[] = edits.lineIds.map((lineId) => ({ lineId, part: "amounts" }));
	choices.push(...(edits.productParts ?? []));
	const items = mergeReceiptLines(own, stored.itemization.items, choices, order).map((item) => ({
		...item,
		// A removed last detail must not be filled back in from storage.
		product: item.product ?? null,
	}));
	const discountMinor = (edits.discount ? mine : stored).itemization.discountMinor ?? 0;
	return {
		amountMinor: Number(
			items.reduce((sum, item) => sum + BigInt(item.netAmountMinor), 0n) - BigInt(discountMinor),
		),
		itemization: { discountMinor, items },
		participantIds: (edits.participants ? mine : stored).participantIds,
	};
}
