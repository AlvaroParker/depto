import { z } from "zod";
import { BillMonth } from "./household-bills";

export const BudgetQuery = z.strictObject({
	month: BillMonth,
	scope: z.enum(["personal", "household"]),
});
export type BudgetQuery = z.infer<typeof BudgetQuery>;

const amount = z.number().int().nonnegative();
export const BudgetChange = BudgetQuery.extend({
	kindId: z.string().trim().min(1).max(150),
	revision: z.uuid().nullable(),
	amountMinor: amount.nullable(),
}).refine((change) => change.amountMinor !== null || change.revision !== null);
export type BudgetChange = z.infer<typeof BudgetChange>;

const totals = z.object({
	expectedMinor: amount.nullable(),
	actualMinor: amount,
	additionalMinor: amount,
	projectedMinor: amount,
	incomplete: z.boolean(),
});

export const BudgetReport = BudgetQuery.extend({
	currency: z.literal("CLP"),
	otherCurrencyCount: z
		.number()
		.int()
		.nonnegative()
		.describe("Gastos del mes en otra moneda. Ningún monto del informe los incluye."),
	today: z.string(),
	historical: z.boolean(),
	totals,
	categories: z.array(
		totals.extend({
			kindId: z.string(),
			name: z.string(),
			limitMinor: amount.nullable(),
			revision: z.string().nullable(),
			remainingMinor: z.number().int().nullable(),
		}),
	),
	commitments: z.array(
		z.object({
			label: z.string(),
			kindId: z.string().nullable(),
			dueDate: z.string().nullable(),
			paidOn: z.string().nullable(),
			expectedMinor: amount.nullable(),
			invoiceMinor: amount.nullable(),
			expectedShareMinor: amount.nullable(),
			estimatedShareMinor: amount.nullable(),
			expenseDate: z.string().nullable(),
			expenseChanged: z.boolean(),
			deleted: z.boolean(),
			possibleMatches: z.number().int().nonnegative(),
			projection: z.enum(["linked", "review", "historical", "unknown", "included"]),
			additionalMinor: amount.nullable(),
		}),
	),
});
export type BudgetReport = z.infer<typeof BudgetReport>;
export type BudgetCategory = BudgetReport["categories"][number];

export const BudgetReadReport = BudgetReport.extend({
	categories: z.array(BudgetReport.shape.categories.element.omit({ revision: true })),
});
