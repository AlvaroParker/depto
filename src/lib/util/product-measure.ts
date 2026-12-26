import {
	type DraftProduct,
	MILLI,
	PRODUCT_UNITS,
	productIssues,
	type ProductUnit,
} from "@/lib/types/product";
import { formatMoney } from "@/lib/util/format";

/** The units prices are compared in. Grams and millilitres are read as parts of a kilo or a litre. */
export type ReferenceUnit = "kg" | "l" | "m" | "un";

const UNITS: Record<
	ProductUnit,
	{ label: string; perReference: bigint; reference: ReferenceUnit }
> = {
	g: { label: "g", perReference: 1_000n, reference: "kg" },
	kg: { label: "kg", perReference: 1n, reference: "kg" },
	l: { label: "L", perReference: 1n, reference: "l" },
	m: { label: "m", perReference: 1n, reference: "m" },
	ml: { label: "ml", perReference: 1_000n, reference: "l" },
	un: { label: "un", perReference: 1n, reference: "un" },
};

export function unitLabel(unit: ProductUnit): string {
	return UNITS[unit].label;
}

/** The unit a printed unit price refers to: receipts show pesos per kilo even for 300 g. */
export function referenceUnit(unit: ProductUnit): ReferenceUnit {
	return UNITS[unit].reference;
}

/**
 * An exact amount of product in billionths of a reference unit. Quantity and package size bring
 * three decimals each, and grams or millilitres three more, so nothing is ever rounded here.
 */
export interface Content {
	nano: bigint;
	unit: ReferenceUnit;
}
const NANO = 1_000_000_000n;

export function contentOf(milli: number, unit: ProductUnit, times = BigInt(MILLI)): Content {
	const { perReference, reference } = UNITS[unit];
	return { nano: (BigInt(milli) * times * 1_000n) / perReference, unit: reference };
}

export interface DerivedPrice {
	/** The division leaves decimals, and `minor` is the nearest whole peso. */
	approximate: boolean;
	minor: number;
	unit: ReferenceUnit;
}

export function pricePerUnit(amountMinor: number | bigint, { nano, unit }: Content): DerivedPrice {
	const pesos = BigInt(amountMinor) * NANO;
	return {
		approximate: pesos % nano !== 0n,
		minor: Number((2n * pesos + nano) / (2n * nano)),
		unit,
	};
}

/**
 * Exact amounts bought and contained, shared by the receipt and the price history.
 * Calculated when shown and never stored. Anything missing or contradictory gives `null`: an unknown
 * quantity is never taken as one.
 */
export function productMeasures(product: DraftProduct | null | undefined): {
	content: Content | null;
	each: Content | null;
} {
	const none = { content: null, each: null };
	if (!product?.quantityMilli || !product.quantityUnit) return none;
	// A wrong barcode says nothing about how much was bought.
	if (productIssues(product).some(({ field }) => field !== "gtin")) return none;
	const bought = contentOf(product.quantityMilli, product.quantityUnit);
	// Weighed or measured products are their own content.
	if (bought.unit !== "un") return { content: bought, each: null };
	const each = bought;
	if (!product.packageSizeMilli || !product.packageSizeUnit) return { content: null, each };
	const packages = BigInt(product.quantityMilli) * BigInt(product.packageCount ?? 1);
	return {
		content: contentOf(product.packageSizeMilli, product.packageSizeUnit, packages),
		each,
	};
}

export function derivePrices(
	product: DraftProduct | null | undefined,
	amountMinor: number | null,
): { content: DerivedPrice | null; each: DerivedPrice | null } {
	if (!amountMinor) return { content: null, each: null };
	const { content, each } = productMeasures(product);
	return {
		content: content && pricePerUnit(amountMinor, content),
		each: each && pricePerUnit(amountMinor, each),
	};
}

/** Quantity by printed unit price, to the nearest peso. `null` when either one is missing. */
export function reportedTotal(product: DraftProduct | null | undefined): number | null {
	if (!product?.quantityMilli || !product.quantityUnit || product.unitPriceMinor == null)
		return null;
	const { nano } = contentOf(product.quantityMilli, product.quantityUnit);
	return Number((2n * BigInt(product.unitPriceMinor) * nano + NANO) / (2n * NANO));
}

const decimal = new Intl.NumberFormat("es-CL", { maximumFractionDigits: 3 });
const plainDecimal = new Intl.NumberFormat("es-CL", {
	maximumFractionDigits: 3,
	useGrouping: false,
});

/** Thousandths as a person types them: `1,5`. It never groups digits, which would look like decimals. */
export function formatMilli(milli: number): string {
	return plainDecimal.format(milli / MILLI);
}

/**
 * Reads a typed quantity, or `null` when it is not one clear number. Chilean receipts print `0,345`
 * and also `0.345`, so a single dot is a decimal point. Only grams and millilitres reach the
 * thousands on a receipt line, and there `1.500` is one thousand five hundred. The unit may be
 * written after the number, as in `345 g`.
 */
export function parseMeasure(text: string, selected: ProductUnit) {
	const input = text.trim();
	const suffix = /\p{L}+$/u.exec(input)?.[0].toLowerCase();
	const unit = suffix ? PRODUCT_UNITS.find((option) => option === suffix) : selected;
	if (!unit) return null;
	const number = suffix ? input.slice(0, -suffix.length).trimEnd() : input;
	const grouped =
		/^[1-9]\d{0,2}(\.\d{3})+(,\d*)?$/.test(number) &&
		(UNITS[unit].perReference > 1n || /[.,].*[.,]/.test(number));
	const match = /^(\d{0,6})(?:[.,](\d{0,3}))?$/.exec(grouped ? number.replaceAll(".", "") : number);
	if (!match || (!match[1] && !match[2])) return null;
	// Digits are put together as text. A float would turn some decimals into other numbers.
	return { milli: Number(match[1] + (match[2] ?? "").padEnd(3, "0")), unit };
}

function formatMeasure(milli: number, unit: ProductUnit): string {
	return `${decimal.format(milli / MILLI)} ${UNITS[unit].label}`;
}

export function formatQuantity(product: DraftProduct): string | null {
	return product.quantityMilli && product.quantityUnit
		? formatMeasure(product.quantityMilli, product.quantityUnit)
		: null;
}

/** "6 × 125 g", "1 L" or "pack de 6". */
export function formatPackage(product: DraftProduct): string | null {
	const size =
		product.packageSizeMilli && product.packageSizeUnit
			? formatMeasure(product.packageSizeMilli, product.packageSizeUnit)
			: null;
	const count = product.packageCount && product.packageCount > 1 ? product.packageCount : null;
	if (!count) return size;
	return size ? `${count} × ${size}` : `pack de ${count}`;
}

/** Every detail that was written, to compare two versions of them. */
export function describeProduct(product: DraftProduct | null | undefined): string {
	if (!product) return "";
	const { quantityUnit, unitPriceMinor } = product;
	return [
		summarizeProduct(product),
		unitPriceMinor == null
			? null
			: `${formatMoney(unitPriceMinor)} por ${unitLabel(referenceUnit(quantityUnit ?? "un"))}`,
		product.gtin && `código de barras ${product.gtin}`,
		product.merchantCode && `código de la tienda ${product.merchantCode}`,
	]
		.filter(Boolean)
		.join(" · ");
}

/** One short text to recognise the product in a list: "2 un de 6 × 125 g · Colún". */
export function summarizeProduct(product: DraftProduct | null | undefined): string {
	if (!product) return "";
	const quantity = formatQuantity(product);
	const content = formatPackage(product);
	const measure = quantity && content ? `${quantity} de ${content}` : (quantity ?? content);
	return [measure, product.name, product.brand].filter(Boolean).join(" · ");
}

/**
 * "$990 c/u · ≈ $1.320 por L". A carton of eggs has two prices by the piece, so the one of each
 * carton says "c/u" and the one of each egg says "por unidad".
 */
export function formatDerivedPrices({ content, each }: ReturnType<typeof derivePrices>): string {
	const amount = ({ approximate, minor }: DerivedPrice) =>
		`${approximate ? "≈ " : ""}${formatMoney(minor)}`;
	return [
		...(each ? [`${amount(each)} c/u`] : []),
		...(content
			? [`${amount(content)} por ${content.unit === "un" ? "unidad" : unitLabel(content.unit)}`]
			: []),
	].join(" · ");
}
