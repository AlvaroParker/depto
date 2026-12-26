import { z } from "zod";
import { gtinProblem } from "@/lib/util/gtin";

/*
 * What a receipt line says about the product itself. It is optional, lives inside the line's JSON,
 * and never takes part in the division of the expense. docs/grocery-lines.md explains each field
 * and how to compare prices with them.
 */

export const PRODUCT_UNITS = ["un", "kg", "g", "l", "ml", "m"] as const;
export type ProductUnit = (typeof PRODUCT_UNITS)[number];

/** Quantities are whole thousandths of their unit, so 0,345 kg is exactly 345. */
export const MILLI = 1_000;
const MAX_MILLI = 1_000_000 * MILLI;
export const MAX_PACKAGE_COUNT = 1_000;

const text = (max: number) =>
	z
		.string()
		.trim()
		.overwrite((value) => value.replaceAll(/\s+/g, " "))
		.max(max, `Usa hasta ${max} caracteres.`);
const milli = z.number().int().max(MAX_MILLI);
const unit = z.enum(PRODUCT_UNITS);
const count = z.number().int().max(MAX_PACKAGE_COUNT);
const price = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** Scanners and people add spaces or hyphens between the digits. */
const gtin = z.string().overwrite((value) => value.replaceAll(/[\s-]/g, ""));

/** Every field of a product, in the order they are stored. */
const fields = {
	name: text(120)
		.min(1)
		.describe(
			"Nombre normalizado, igual en todas las tiendas, sin marca ni tamaño. Ej.: Leche entera.",
		),
	brand: text(80).min(1).describe("Marca. Ej.: Colún."),
	gtin: gtin.describe(
		"Código de barras EAN/UPC/GTIN de 8, 12, 13 o 14 dígitos, con su dígito verificador. Los códigos internos de balanza van en merchantCode.",
	),
	merchantCode: text(64)
		.min(1)
		.describe("Código interno (SKU) que imprime el comercio. Solo identifica dentro de él."),
	quantityMilli: milli
		.positive()
		.describe(
			"Cantidad comprada en milésimas de quantityUnit: 2 unidades = 2000; 0,345 kg = 345. En un debe ser entera.",
		),
	quantityUnit: unit.describe("Unidad de la cantidad. Obligatoria junto con quantityMilli."),
	packageSizeMilli: milli
		.positive()
		.describe("Contenido de cada envase, en milésimas de packageSizeUnit: 1 L = 1000 en l."),
	packageSizeUnit: unit.describe("Unidad del contenido. Obligatoria junto con packageSizeMilli."),
	packageCount: count
		.positive()
		.describe("Envases dentro de cada unidad comprada. Ej.: 6 en un pack de 6 yogures."),
	unitPriceMinor: price.describe(
		"Precio por unidad tal como aparece impreso, en pesos enteros por un, kg, l o m, aunque la cantidad esté en g o ml. Requiere cantidad. No lo calcules: omítelo si no aparece.",
	),
};
type Field = keyof typeof fields;
const FIELD_NAMES = Object.keys(fields) as Field[];

export interface ProductIssue {
	field: Field;
	message: string;
}

/** What makes the details of a product contradictory or impossible, by field. */
export function productIssues(product: DraftProduct): ProductIssue[] {
	const issues: ProductIssue[] = [];
	const add = (field: Field, message: string) => issues.push({ field, message });
	const measure = (
		amount: "packageSizeMilli" | "quantityMilli",
		unitField: "packageSizeUnit" | "quantityUnit",
	) => {
		const value = product[amount];
		const valueUnit = product[unitField];
		if (value == null) {
			if (valueUnit != null) add(unitField, "Falta la cantidad de esta unidad.");
			return;
		}
		if (value <= 0) add(amount, "Debe ser mayor que cero.");
		else if (valueUnit == null) add(unitField, "Falta la unidad.");
		else if (valueUnit === "un" && value % MILLI !== 0)
			add(amount, "Usa unidades enteras, o cambia a kg o L.");
	};
	measure("quantityMilli", "quantityUnit");
	if (product.unitPriceMinor != null && product.quantityMilli == null)
		add("quantityMilli", "Falta la cantidad de ese precio.");
	measure("packageSizeMilli", "packageSizeUnit");
	if (product.packageCount != null && product.packageCount <= 0)
		add("packageCount", "Debe ser mayor que cero.");
	if (product.gtin) {
		const problem = gtinProblem(product.gtin);
		if (problem) add("gtin", problem);
	}
	return issues;
}

function reportIssues(product: DraftProduct, context: z.RefinementCtx): void {
	for (const { field, message } of productIssues(product))
		context.addIssue({ code: "custom", message, path: [field] });
}

// Inputs are strict: a misspelled field fails instead of being lost.
export const ProductInputSchema = z.strictObject(fields).partial().superRefine(reportIssues);

/** Stored products are read loosely, so a field added by a later version never breaks a page. */
export const ProductSchema = z.object(fields).partial();

/** Changes some fields of a stored product. An omitted field stays, and null removes it. */
export const ProductEditSchema = z.strictObject(
	Object.fromEntries(
		Object.entries(fields).map(([name, field]) => [name, field.nullable().optional()]),
	) as { [F in Field]: z.ZodOptional<z.ZodNullable<(typeof fields)[F]>> },
);

const draftText = (max: number) => text(max).nullable();
/** Details still being written. `productIssues` judges them when the expense is recorded. */
export const DraftProductSchema = z
	.strictObject({
		name: draftText(120),
		brand: draftText(80),
		gtin: gtin.max(32, "Usa hasta 32 caracteres.").nullable(),
		merchantCode: draftText(64),
		quantityMilli: milli.nonnegative().nullable(),
		quantityUnit: unit.nullable(),
		packageSizeMilli: milli.nonnegative().nullable(),
		packageSizeUnit: unit.nullable(),
		packageCount: count.nonnegative().nullable(),
		unitPriceMinor: price.nullable(),
	})
	.partial();

/** Like `ProductSchema`, for the details a draft already holds. */
export const StoredDraftProductSchema = z.object(DraftProductSchema.shape);

export type Product = z.infer<typeof ProductSchema>;
export type ProductEdit = z.infer<typeof ProductEditSchema>;
export type DraftProduct = z.infer<typeof DraftProductSchema>;

/** A unit says nothing without its amount. */
const AMOUNT_OF: Partial<Record<Field, Field>> = {
	packageSizeUnit: "packageSizeMilli",
	quantityUnit: "quantityMilli",
};

/**
 * The fields that say something, always in the same order, or `undefined` when there are none. A
 * fixed order keeps the stored text identical, so the history never shows an edit nobody made.
 */
export function compactProduct<T extends DraftProduct>(product: T | null | undefined) {
	if (!product) return undefined;
	const entries = FIELD_NAMES.flatMap((name) => {
		const stored = product[name];
		// The same clean-up as the schemas, so text compares equal before and after it is saved.
		const value = typeof stored === "string" ? stored.trim().replaceAll(/\s+/g, " ") : stored;
		const amount = AMOUNT_OF[name];
		const empty = value == null || value === "" || (amount && product[amount] == null);
		return empty ? [] : [[name, value] as const];
	});
	return entries.length
		? (Object.fromEntries(entries) as { [F in keyof T]?: NonNullable<T[F]> })
		: undefined;
}

export function applyProductEdit(
	stored: Product | undefined,
	edit: ProductEdit | null | undefined,
): Product | undefined {
	if (edit === undefined) return stored;
	return edit === null ? undefined : compactProduct({ ...stored, ...edit });
}

/** Fields that only mean something together, so two people's edits never mix half of each. */
const PRODUCT_PART_FIELDS = {
	quantity: ["quantityMilli", "quantityUnit", "unitPriceMinor"],
	package: ["packageSizeMilli", "packageSizeUnit", "packageCount"],
	name: ["name"],
	brand: ["brand"],
	gtin: ["gtin"],
	merchantCode: ["merchantCode"],
} satisfies Record<string, Field[]>;
export type ProductPart = keyof typeof PRODUCT_PART_FIELDS;
export const PRODUCT_PARTS = Object.keys(PRODUCT_PART_FIELDS) as ProductPart[];

type MaybeProduct = DraftProduct | null | undefined;

/** What one part says, or an empty product. Choosing a unit without an amount says nothing. */
export function productPart(product: MaybeProduct, part: ProductPart): DraftProduct {
	const compact = compactProduct(product);
	return Object.fromEntries(
		PRODUCT_PART_FIELDS[part].flatMap((field) =>
			compact?.[field] === undefined ? [] : [[field, compact[field]]],
		),
	);
}

/** `product` with one part as it is in `source`, including when there it says nothing. */
export function withProductPart(
	product: MaybeProduct,
	source: MaybeProduct,
	part: ProductPart,
): DraftProduct | undefined {
	const kept = { ...product };
	for (const field of PRODUCT_PART_FIELDS[part]) delete kept[field];
	return compactProduct({ ...kept, ...productPart(source, part) });
}

export function sameProduct(left: MaybeProduct, right: MaybeProduct): boolean {
	return JSON.stringify(compactProduct(left)) === JSON.stringify(compactProduct(right));
}

interface ProductLine {
	id?: string;
	product?: DraftProduct | null;
	type?: "charge" | "product";
}

/**
 * Prepares lines for storage. A client that does not know about product details leaves `product`
 * out, such as a page opened before this version, and the line keeps what was stored under its id.
 * Only an explicit `null` removes them.
 */
export function withStoredProducts<T extends ProductLine>(
	items: T[],
	stored: readonly ProductLine[] | undefined,
): T[] {
	const byId = new Map(stored?.map((item) => [item.id, item.product]));
	return items.map((item) => {
		const kept =
			item.product === undefined && item.type !== "charge" && item.id
				? byId.get(item.id)
				: item.product;
		const line = { ...item };
		delete line.product;
		const product = compactProduct(kept);
		return product ? { ...line, product } : line;
	});
}
