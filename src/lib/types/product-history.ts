import { z } from "zod";
import { ExpenseDateSchema } from "./expense";
import { AllocatedReceiptSchema } from "./itemization";

const Source = z.object({ expenseId: z.string().min(1), itemId: z.string().min(1) });

export const ProductHistoryQuery = z
	.strictObject({
		q: z
			.string()
			.trim()
			.max(200)
			.default("")
			.describe("Texto de la boleta, nombre, marca, GTIN o código de tienda."),
		dateFrom: ExpenseDateSchema.optional(),
		dateTo: ExpenseDateSchema.optional(),
		matchNames: z
			.boolean()
			.default(false)
			.describe(
				"Solo con autorización explícita para esta consulta. Sugiere coincidencias por nombre de producto o comercio cuando faltan códigos o RUT.",
			),
		source: Source.optional().describe(
			"Copia la referencia de un resultado y conserva los filtros para ver sus líneas y comercios.",
		),
		page: z.number().int().min(1).max(1000).default(1),
	})
	.refine(({ dateFrom, dateTo }) => !dateFrom || !dateTo || dateFrom <= dateTo, {
		message: "La fecha final debe ser igual o posterior a la inicial.",
		path: ["dateTo"],
	});

const Purchase = z.object({
	expenseId: z.string(),
	expenseName: z.string(),
	expenseDate: z.string(),
	merchantName: z.string().nullable(),
	merchantRut: z.string().nullable(),
});

export const ProductLine = AllocatedReceiptSchema.shape.items.element
	.pick({
		id: true,
		label: true,
		product: true,
		netAmountMinor: true,
		originalAmountMinor: true,
		lineDiscountMinor: true,
		discountMinor: true,
		finalAmountMinor: true,
	})
	.extend(Purchase.shape);

const Price = z.object({
	minor: z.number().int(),
	approximate: z.boolean(),
	unit: z.enum(["kg", "l", "m", "un"]),
});

const Observation = Purchase.extend({
	lineCount: z.number(),
	price: Price.nullable(),
});

export const ProductSummary = z.object({
	source: Source,
	label: z.string(),
	product: ProductLine.shape.product,
	match: z.enum(["gtin", "merchant_code", "suggested_code", "suggested_name", "individual"]),
	purchaseCount: z.number(),
	purchaseDays: z.number(),
	firstDate: z.string(),
	latest: Observation,
	previousDayPurchase: Observation.nullable(),
	change: z
		.object({
			direction: z.enum(["up", "down", "same"]),
			percentMagnitude: z
				.number()
				.describe(
					"Magnitud redondeada a una décima. Si es 0 y la dirección cambia, varió menos del 0,1 %.",
				),
		})
		.nullable(),
});

export const ProductHistory = z.object({
	currency: z.literal("CLP"),
	priceBasis: z.literal("netAmountMinor"),
	matchNames: z.boolean(),
	truncated: z.boolean(),
	lineCount: z.number(),
	page: z.number(),
	pageSize: z.number(),
	total: z.number().describe("Grupos en la búsqueda o líneas al indicar source."),
	results: z.array(ProductSummary),
	lines: z.array(ProductLine.extend({ price: Price.nullable() })),
	merchants: z.array(
		z.object({
			match: z.enum(["rut", "suggested_name"]),
			purchaseCount: z.number(),
			latest: Observation,
		}),
	),
	merchantCount: z.number(),
	unassignedPurchases: z.number(),
});

export type ProductHistoryQuery = z.infer<typeof ProductHistoryQuery>;
export type ProductHistory = z.infer<typeof ProductHistory>;
export type ProductLine = z.infer<typeof ProductLine>;
export type ProductSummary = z.infer<typeof ProductSummary>;
