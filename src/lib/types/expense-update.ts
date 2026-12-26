import { z } from "zod";
import { ExpenseFieldsSchema, ExpensePatchSchema, type ExpenseDetail } from "./expense";
import { ExpenseItemSchema } from "./itemization";
import { applyProductEdit, ProductEditSchema } from "./product";

const ItemEditSchema = ExpenseItemSchema.partial().extend({
	id: z.string().min(1),
	participantIds: ExpenseItemSchema.shape.participantIds.nullable(),
	originalAmountMinor: ExpenseItemSchema.shape.originalAmountMinor
		.nullable()
		.describe("Precio impreso antes del descuento propio. Usa null para quitarlo."),
	lineDiscountMinor: ExpenseItemSchema.shape.lineDiscountMinor
		.nullable()
		.describe("Descuento propio de la línea. Usa null para quitarlo."),
	product: ProductEditSchema.nullable()
		.optional()
		.describe(
			"Cambia solo los detalles enviados del producto; null en un campo lo quita, y null aquí los quita todos.",
		),
	remove: z.boolean().optional(),
});

/** An omitted field keeps the stored value, and null removes it. */
function editOptional<T>(edit: T | null | undefined, stored: T | undefined): T | undefined {
	return edit === null ? undefined : (edit ?? stored);
}

export const SparseExpensePatchSchema = ExpenseFieldsSchema.partial().extend({
	expectedVersion: z.number().int().positive().optional(),
	itemEdits: z.array(ItemEditSchema).min(1).max(300).optional(),
	resetPaidReimbursements: z.boolean().optional(),
});

export const ExpenseUpdatePreviewSchema = z.object({
	version: z.number().int(),
	beforePayerId: z.string(),
	afterPayerId: z.string(),
	changes: z.array(
		z.object({
			participantId: z.string(),
			beforeAmountMinor: z.number().nullable(),
			afterAmountMinor: z.number().nullable(),
			deltaMinor: z.number(),
			remainingBeforeMinor: z.number(),
			remainingAfterMinor: z.number(),
			releasedMinor: z.number(),
			paymentReset: z.boolean(),
			proofRemoved: z.boolean(),
		}),
	),
	requiresPaidReset: z.boolean(),
});

export function mergeExpensePatch(
	expense: ExpenseDetail,
	patch: z.infer<typeof SparseExpensePatchSchema>,
) {
	const stored = new Map(expense.itemization?.items.map((item) => [item.id, item.product]));
	// Saving puts the stored product back on every line that does not mention one.
	let itemization =
		patch.itemization ??
		(expense.itemization
			? {
					...expense.itemization,
					items: expense.itemization.items.map((item) => ({ ...item, product: undefined })),
				}
			: undefined);
	if (patch.itemEdits) {
		if (!itemization || patch.itemization)
			throw new RangeError("Envía itemEdits solo para corregir líneas de una compra existente.");
		const edits = new Map(patch.itemEdits.map((edit) => [edit.id, edit]));
		if (edits.size !== patch.itemEdits.length) throw new RangeError("No repitas ID de línea.");
		const items = itemization.items.flatMap((item) => {
			const edit = item.id && edits.get(item.id);
			if (!edit) return [item];
			edits.delete(edit.id);
			if (edit.remove) return [];
			return [
				{
					...item,
					...edit,
					participantIds: editOptional(edit.participantIds, item.participantIds),
					originalAmountMinor: editOptional(edit.originalAmountMinor, item.originalAmountMinor),
					lineDiscountMinor: editOptional(edit.lineDiscountMinor, item.lineDiscountMinor),
					product:
						edit.product === undefined
							? undefined
							: (applyProductEdit(stored.get(edit.id), edit.product) ?? null),
				},
			];
		});
		if (edits.size) throw new RangeError("No encontramos una de las líneas en este gasto.");
		itemization = { ...itemization, items };
	}
	const splitMode = patch.splitMode ?? expense.splitMode;
	const shareAllocations =
		patch.shareAllocations ??
		(!itemization && splitMode !== "equal"
			? expense.shares.map((s) => ({
					participantId: s.participant.id,
					shareAmountMinor: s.shareAmountMinor,
				}))
			: undefined);
	return ExpensePatchSchema.safeParse({
		name: expense.name,
		description: expense.description,
		currency: expense.currency,
		amountMinor: expense.amountMinor,
		kindId: expense.kind.id,
		paidByParticipantId: expense.payer.id,
		expenseDate: expense.expenseDate,
		participantIds:
			expense.itemization?.defaultParticipantIds ?? expense.shares.map((s) => s.participant.id),
		...patch,
		itemization,
		splitMode,
		shareAllocations,
	});
}
