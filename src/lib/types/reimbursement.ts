import { z } from "zod";
import { santiagoDate } from "@/lib/util/calendar";
import { ExpenseDateSchema } from "./expense";

/** What recorded the transfer: an exact amount, one share, a reviewed set, or a new expense. */
export const ReimbursementSourceSchema = z.enum(["exact", "mark", "bulk", "initial"]);
/**
 * `recorded` was captured as it happened. The others were rebuilt from a payment that predates the
 * transfer ledger; `reconstructed_unverified` may have originally covered more than it shows.
 */
export const ReimbursementEvidenceSchema = z.enum([
	"recorded",
	"reconstructed",
	"reconstructed_unverified",
]);
export type ReimbursementEvidence = z.infer<typeof ReimbursementEvidenceSchema>;

/** Use the same calendar for web submissions, assistant calls and duplicate checks. */
export const TransferDateSchema = ExpenseDateSchema.refine(
	(date) => date <= santiagoDate(),
	"La fecha de la transferencia no puede ser futura.",
);

export const RecordReimbursementSchema = z.object({
	paidToParticipantId: z.string().min(1),
	amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	confirmedUnappliedMinor: z
		.number()
		.int()
		.nonnegative()
		.max(Number.MAX_SAFE_INTEGER)
		.optional()
		.describe(
			"Copia unappliedMinor de get_my_debt_breakdown, incluso si es cero. Si es mayor que cero, confirma antes con el usuario que hizo otra transferencia. Si falta, espera a que Depto pueda verificarlo.",
		),
	expenseIds: z
		.array(z.string().min(1))
		.min(1)
		.max(100)
		.refine((ids) => new Set(ids).size === ids.length, "No repitas gastos.")
		.optional()
		.describe("Aplica el pago en este orden. Omitir para pagar primero los gastos más antiguos."),
	paidOn: TransferDateSchema.optional().describe(
		"Día de la transferencia en Chile, YYYY-MM-DD, hasta hoy en Santiago. Envíalo solo si el usuario lo indicó. Nunca lo estimes.",
	),
	idempotencyKey: z.string().trim().min(1).max(128),
});
/** The transfer as it was recorded, plus what became of it since. */
export const ReimbursementResultSchema = z.object({
	id: z.string(),
	unsupportedCurrency: z
		.literal(true)
		.optional()
		.describe(
			"El pago original incluye gastos en otra moneda. Conserva los importes históricos sin interpretarlos como pesos.",
		),
	paidAt: z.string(),
	paidOn: z.string().nullable(),
	amountMinor: z.number(),
	remainingMinor: z
		.number()
		.describe("Saldo que quedó al registrar el pago. No es el saldo actual."),
	proofAttached: z.boolean(),
	appliedMinor: z.number().describe("Monto aplicado ahora a gastos vigentes."),
	heldMinor: z
		.number()
		.describe(
			"Monto reservado para gastos eliminados por si se restauran. No está disponible para otros gastos.",
		),
	/** Money from this transfer that no expense uses now. It does not lower any debt by itself. */
	unappliedMinor: z.number(),
	voidedAt: z.string().nullable(),
	allocations: z.array(
		z.object({
			expenseId: z.string(),
			shareId: z.string(),
			amountMinor: z.number(),
			remainingMinor: z.number(),
			releasedAt: z.string().nullable(),
		}),
	),
});
export const ExpenseReimbursementSchema = z.object({
	reversedAt: z.string().nullable(),
	reversedByUserId: z.string().nullable(),
	/** Why the amount stopped applying. Null while it applies, and when the reason is unknown. */
	releaseReason: z.enum(["reopened", "released", "expense_edited", "voided"]).nullable(),
	id: z.string(),
	paidAt: z.string(),
	paidOn: z.string().nullable(),
	voidedAt: z.string().nullable(),
	source: ReimbursementSourceSchema,
	evidence: ReimbursementEvidenceSchema,
	debtorId: z.string(),
	creditorId: z.string(),
	amountMinor: z.number(),
	proofAttached: z.boolean(),
});
