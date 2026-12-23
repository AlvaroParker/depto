import { z } from "zod";
import { compactProduct, ProductInputSchema, ProductSchema } from "./product";

const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const ParticipantIdsSchema = z
	.array(z.string().trim().min(1))
	.min(1)
	.max(90)
	.refine((ids) => new Set(ids).size === ids.length, "No repitas participantes.");

export const ExpenseItemSchema = z.object({
	id: z.string().trim().min(1).max(100).optional(),
	label: z.string().trim().min(1).max(200),
	netAmountMinor: amount.describe(
		"Importe de la línea después de descuentos propios y antes del descuento global.",
	),
	originalAmountMinor: amount
		.optional()
		.describe(
			"Precio impreso antes del descuento propio. Envíalo junto con lineDiscountMinor solo si la línea tiene descuento.",
		),
	lineDiscountMinor: amount
		.optional()
		.describe(
			"Descuento propio de la línea: originalAmountMinor menos este valor debe dar netAmountMinor.",
		),
	type: z
		.enum(["product", "charge"])
		.optional()
		.describe(
			"charge para despacho, propina u otro cargo: se reparte como cualquier línea, pero no recibe descuento global. Por defecto, product.",
		),
	product: ProductInputSchema.nullable()
		.optional()
		.describe(
			"Detalles opcionales del producto, tal como aparecen en la boleta. No cambian importes ni partes. Solo para productos. Al editar una línea guardada, omitirlo conserva los suyos y null los quita.",
		),
	participantIds: ParticipantIdsSchema.optional().describe(
		"Reemplaza los participantes predeterminados solo para esta línea.",
	),
});

export const ItemizationSchema = z.object({
	items: z.array(ExpenseItemSchema).min(1).max(300),
	discountMinor: amount
		.optional()
		.describe(
			"Descuento global del recibo, en pesos. Se reparte solo entre los productos, según su importe.",
		),
});

export const ItemizationInputSchema = z.object({
	amountMinor: amount.positive(),
	participantIds: ParticipantIdsSchema,
	itemization: ItemizationSchema,
});

export const AllocatedReceiptSchema = z.object({
	defaultParticipantIds: ParticipantIdsSchema,
	discountMinor: amount,
	items: z.array(
		ExpenseItemSchema.extend({
			id: z.string(),
			product: ProductSchema.optional(),
			discountMinor: amount,
			finalAmountMinor: amount,
			shareAllocations: z.array(z.object({ participantId: z.string(), shareAmountMinor: amount })),
		}),
	),
});

export type ItemizationInput = z.infer<typeof ItemizationInputSchema>;
export type AllocatedReceipt = z.infer<typeof AllocatedReceiptSchema>;

export function allocateReceipt(input: ItemizationInput) {
	const { items, discountMinor = 0 } = input.itemization;
	const gross = items.reduce((sum, item) => sum + BigInt(item.netAmountMinor), 0n);
	const discount = BigInt(discountMinor);
	if (gross === 0n || gross - discount !== BigInt(input.amountMinor)) {
		throw new RangeError(
			`Las líneas menos el descuento suman ${gross - discount} CLP. El total declarado es ${input.amountMinor} CLP. Diferencia: ${gross - discount - BigInt(input.amountMinor)} CLP.`,
		);
	}
	const ids = items.flatMap((item) => (item.id ? [item.id] : []));
	if (new Set(ids).size !== ids.length)
		throw new RangeError("Los ID de las líneas deben ser únicos.");
	for (const item of items) {
		const { lineDiscountMinor, netAmountMinor, originalAmountMinor } = item;
		if (item.type === "charge" && item.product)
			throw new RangeError(`«${item.label}» es un cargo y no lleva detalles de producto.`);
		if (originalAmountMinor === undefined && lineDiscountMinor === undefined) continue;
		if (
			originalAmountMinor === undefined ||
			lineDiscountMinor === undefined ||
			originalAmountMinor - lineDiscountMinor !== netAmountMinor
		)
			throw new RangeError(
				`En «${item.label}», el precio original menos su descuento debe dar el importe de la línea (${netAmountMinor} CLP).`,
			);
	}
	// The whole-receipt discount lowers products only. A discounted charge carries its own discount.
	const products = items.reduce(
		(sum, item) => (item.type === "charge" ? sum : sum + BigInt(item.netAmountMinor)),
		0n,
	);
	if (discount > products)
		throw new RangeError(
			`El descuento global (${discount} CLP) supera la suma de los productos (${products} CLP). Los cargos no reciben descuento global.`,
		);
	const discounts = items.map((item, index) => {
		if (item.type === "charge" || products === 0n) return { index, whole: 0, remainder: 0n };
		const numerator = discount * BigInt(item.netAmountMinor);
		return { index, whole: Number(numerator / products), remainder: numerator % products };
	});
	const left = discountMinor - discounts.reduce((sum, part) => sum + part.whole, 0);
	// Largest fractional remainder first; receipt order breaks ties.
	const priority = [...discounts].sort((a, b) =>
		a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
	);
	for (const part of priority.slice(0, left)) part.whole++;
	const totals = new Map(input.participantIds.map((id) => [id, 0]));
	const allocated = items.map((item, index) => {
		const finalAmountMinor = item.netAmountMinor - discounts[index].whole;
		const recipients = [...(item.participantIds ?? input.participantIds)].sort();
		const each = Math.floor(finalAmountMinor / recipients.length);
		const extra = finalAmountMinor % recipients.length;
		// Leftover units go to whoever has been allocated the least so far, so rounding
		// spreads across the receipt instead of always landing on the same participant.
		const extraRecipients = new Set(
			[...recipients]
				.sort((a, b) => (totals.get(a) ?? 0) - (totals.get(b) ?? 0) || (a < b ? -1 : 1))
				.slice(0, extra),
		);
		const shareAllocations = recipients.map((participantId) => {
			const shareAmountMinor = each + Number(extraRecipients.has(participantId));
			totals.set(participantId, (totals.get(participantId) ?? 0) + shareAmountMinor);
			return { participantId, shareAmountMinor };
		});
		// The details describe the product. Nothing above reads them, so they never move a peso.
		const product = compactProduct(item.product);
		// Keep keys in AllocatedReceiptSchema order. Re-parsing a stored item through Zod
		// must yield the same JSON text, or the item history logs phantom edits.
		return {
			id: item.id ?? crypto.randomUUID(),
			label: item.label,
			netAmountMinor: item.netAmountMinor,
			...(item.lineDiscountMinor === undefined
				? {}
				: {
						originalAmountMinor: item.originalAmountMinor,
						lineDiscountMinor: item.lineDiscountMinor,
					}),
			...(item.type === "charge" ? { type: item.type } : {}),
			...(product ? { product } : {}),
			...(item.participantIds ? { participantIds: item.participantIds } : {}),
			discountMinor: discounts[index].whole,
			finalAmountMinor,
			shareAllocations,
		};
	});
	if (totals.size > 90) throw new RangeError("El máximo es de 90 participantes por gasto.");
	return {
		itemization: { items: allocated, discountMinor, defaultParticipantIds: input.participantIds },
		shareAllocations: [...totals.keys()].sort().map((participantId) => ({
			participantId,
			shareAmountMinor: totals.get(participantId)!,
		})),
	};
}
