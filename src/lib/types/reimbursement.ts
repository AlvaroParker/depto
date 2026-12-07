import { z } from "zod";

export const RecordReimbursementSchema = z.object({
	paidToParticipantId: z.string().min(1),
	amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	expenseIds: z
		.array(z.string().min(1))
		.min(1)
		.max(100)
		.refine((ids) => new Set(ids).size === ids.length, "No repitas gastos.")
		.optional()
		.describe("Aplica el pago en este orden. Omitir para pagar primero los gastos más antiguos."),
	idempotencyKey: z.string().trim().min(1).max(128),
});
export const ReimbursementResultSchema = z.object({
	id: z.string(),
	paidAt: z.string(),
	amountMinor: z.number(),
	remainingMinor: z.number(),
	proofAttached: z.boolean(),
	allocations: z.array(
		z.object({
			expenseId: z.string(),
			shareId: z.string(),
			amountMinor: z.number(),
			remainingMinor: z.number(),
		}),
	),
});
export const ExpenseReimbursementSchema = z.object({
	reversedAt: z.string().nullable(),
	reversedByUserId: z.string().nullable(),
	id: z.string(),
	paidAt: z.string(),
	debtorId: z.string(),
	creditorId: z.string(),
	amountMinor: z.number(),
	proofAttached: z.boolean(),
});
