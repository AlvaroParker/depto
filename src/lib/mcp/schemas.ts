import { z } from "zod";
import { ExpenseDateSchema, ExpenseFieldsSchema } from "@/lib/types/expense";
import { ExpenseKindIconKeySchema } from "@/lib/types/expense-kind";

import { AllocatedReceiptSchema } from "@/lib/types/itemization";

import { ExpenseReimbursementSchema, ReimbursementEvidenceSchema } from "@/lib/types/reimbursement";

const money = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const ParticipantSchema = z.object({
	id: z.string(),
	name: z.string(),
	slug: z.string(),
	sortOrder: z.number().int(),
});
export const KindSchema = z.object({
	id: z.string(),
	name: z.string(),
	iconKey: ExpenseKindIconKeySchema,
	sortOrder: z.number().int(),
});
export const FileMetadataSchema = z.object({
	filename: z.string(),
	contentType: z.string(),
	sizeBytes: money,
});
const ProofSchema = FileMetadataSchema.extend({
	uploadedAt: z.string(),
	uploadedByUserId: z.string(),
});
export const ShareSchema = z.object({
	paymentReview: z
		.string()
		.optional()
		.describe(
			"Confirmación de esta parte en get_expense. Reenvíala sin cambios al modificar el pago.",
		),
	paymentEffect: z
		.object({
			kind: z
				.enum(["record", "reuse", "release"])
				.describe(
					"Al cambiar el estado, record registra un pago nuevo, reuse vuelve a aplicar dinero ya registrado y release deja dinero sin aplicar.",
				),
			amountMinor: money,
			revision: z.number().int().nonnegative(),
			requiresReview: z.boolean(),
			requiresAmount: z.boolean().optional(),
			unappliedMinor: money
				.optional()
				.describe(
					"Dinero enviado a esta persona que no cubre gastos. Si es mayor que cero, confirma que se trata de otro pago.",
				),
		})
		.optional(),
	reimbursedMinor: money.describe("Total cubierto, incluido el monto compensado por acuerdo."),
	settledMinor: money
		.optional()
		.describe("Parte del total cubierto por acuerdos, sin transferencia entre estas dos personas."),
	remainingMinor: money,
	id: z.string(),
	participant: ParticipantSchema,
	shareAmountMinor: money,
	status: z.enum(["settled", "pending", "paid"]),
	paidToParticipantId: z.string().nullable(),
	paidAt: z.string().nullable(),
	markedByUserId: z.string().nullable(),
	paymentProof: ProofSchema.nullable(),
});
export const ExpenseSummarySchema = z.object({
	deletedAt: z.string().optional(),
	id: z.string(),
	name: z.string(),
	description: z.string().nullable(),
	amountMinor: money,
	currency: z.string(),
	expenseDate: z.string(),
	payer: ParticipantSchema,
	hasReceipt: z.boolean(),
	kind: KindSchema,
	shares: z.array(ShareSchema),
	splitMode: z.enum(["equal", "custom", "open"]),
});
export const ExpenseSchema = ExpenseSummarySchema.extend({
	reimbursements: z.array(ExpenseReimbursementSchema),
	previousPaymentProofs: z
		.array(
			ProofSchema.extend({
				id: z.number().int(),
				reimbursementId: z.string().nullable(),
				shareId: z.string(),
				uploadedByName: z.string().nullable(),
			}),
		)
		.describe(
			"Comprobantes que ya no se muestran en ninguna parte. Lee uno con read_expense_file y su id como proofId.",
		),
	merchantName: z.string().nullable(),
	merchantRut: z.string().nullable(),
	receiptType: z.string().nullable(),
	folio: z.string().nullable(),
	version: z.number().int().positive(),
	itemization: AllocatedReceiptSchema.nullable(),
	receiptFilename: z.string().nullable(),
	receiptContentType: z.string().nullable(),
	receiptSizeBytes: money.nullable(),
	createdByUserId: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
});
export const PageSchema = z.object({
	expenses: z.array(ExpenseSummarySchema),
	page: z.number().int(),
	pageSize: z.number().int(),
	total: money,
});
const UnsupportedCurrencySchema = z
	.boolean()
	.optional()
	.describe(
		"true si hay una deuda pendiente en otra moneda entre ambas personas. Los montos solo incluyen CLP, y los pagos completos y exactos se rechazan con UNSUPPORTED_CURRENCY.",
	);
export const BalanceSchema = z.object({
	view: z.literal("personal"),
	participantId: z.string(),
	amountOwedMinor: money,
	owedExpenseCount: money,
	amountDueToMeMinor: money,
	dueToMeExpenseCount: money,
	spentSoFarMinor: money,
	expectedSpendMinor: money,
	debtsByParticipant: z.array(
		z.object({
			participant: ParticipantSchema,
			amountOwedMinor: money,
			amountDueToMeMinor: money,
			amountOwedExpenseCount: money,
			amountDueToMeExpenseCount: money,
			unsupportedCurrency: UnsupportedCurrencySchema,
		}),
	),
	recentExpenses: z.array(ExpenseSummarySchema),
});
export const DebtInputSchema = z.object({
	counterpartyId: z
		.string()
		.min(1)
		.describe("ID de la otra persona; consulta primero los datos de referencia."),
	direction: z
		.enum(["due_to_caller", "owed_by_caller"])
		.describe("due_to_caller: me debe; owed_by_caller: le debo."),
	page: z.number().int().min(1).max(1_000_000).default(1),
	pageSize: z.number().int().min(1).max(100).default(25),
});
export const DebtSchema = z.object({
	totalAmountMinor: money,
	totalExpenseCount: money,
	unappliedMinor: money.describe(
		"Pagos en la misma dirección que hoy no cubren ningún gasto, por ejemplo tras reabrirlo. Es informativo: no está descontado de totalAmountMinor.",
	),
	unsupportedCurrency: UnsupportedCurrencySchema,
	expenses: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			expenseDate: z.string(),
			shareAmountMinor: money.describe("Lo que la parte todavía debe."),
			shareId: z
				.string()
				.describe("ID de la parte pendiente. Envíalo al pagarla con set_my_payment_status."),
		}),
	),
	page: z.number().int(),
	pageSize: z.number().int(),
});
export const ReportInputSchema = z
	.object({
		dateFrom: ExpenseDateSchema.describe("Inicio inclusivo, YYYY-MM-DD."),
		dateTo: ExpenseDateSchema.describe("Fin inclusivo, YYYY-MM-DD."),
		payer: z.string().optional(),
		kind: z.string().optional(),
	})
	.refine((input) => input.dateFrom <= input.dateTo, {
		path: ["dateTo"],
		message: "La fecha final debe ser igual o posterior a la inicial.",
	});
export const ReportSchema = z.object({
	dateFrom: z.string(),
	dateTo: z.string(),
	currency: z.literal("CLP"),
	totalAmountMinor: money,
	expenseCount: money,
	groups: z.array(
		z.object({
			kindId: z.string(),
			kindName: z.string(),
			payerId: z.string(),
			payerName: z.string(),
			amountMinor: money,
			expenseCount: money,
		}),
	),
});
export const BulkPaymentPreviewSchema = z.object({
	amountDueToMeMinor: money,
	confirmationToken: z.string().nullable(),
	expenseCount: money,
	obligations: z.array(
		z.object({
			expenseDate: z.string(),
			expenseId: z.string(),
			expenseVersion: z.number().int().positive(),
			name: z.string(),
			remainingMinor: money,
			shareId: z.string(),
		}),
	),
	paidToParticipant: ParticipantSchema,
	totalAmountMinor: money,
	unapplied: z
		.object({
			amountMinor: money,
			transferIds: z
				.array(z.string())
				.describe("Transferencias con ese dinero, la más antigua primero."),
		})
		.nullable()
		.describe(
			"Dinero que el usuario ya transfirió a esa persona y que no cubre ningún gasto. Este pago no lo usa. Si no es null, pregunta si se trata de otra transferencia antes de confirmar.",
		),
});
export const PaymentSchema = z.object({
	amountPaidMinor: money.describe("Total confirmado originalmente. No cambia en un reintento."),
	appliedMinor: money.describe("Parte de recordedMinor que hoy cubre gastos activos."),
	evidence: ReimbursementEvidenceSchema.describe(
		"reconstructed_unverified: pago antiguo del que no se conserva todo. No supongas qué pasó con la diferencia entre amountPaidMinor y recordedMinor.",
	),
	heldMinor: money.describe("Parte de recordedMinor retenida en gastos eliminados."),
	paidAt: z.string(),
	paidExpenseCount: money,
	paidToParticipant: ParticipantSchema,
	proofAttached: z
		.boolean()
		.describe(
			"Indica si el pago original incluyó un comprobante. Un reintento no agrega ni sustituye archivos.",
		),
	recordedMinor: money.describe("Monto del pago que Depto tiene registrado."),
	unappliedMinor: money.describe("Parte de recordedMinor que ya no cubre ningún gasto."),
	unsupportedCurrency: z
		.boolean()
		.optional()
		.describe(
			"true si el pago antiguo pudo incluir gastos en otra moneda. No presentes los montos de esta confirmación como pesos ni los sumes.",
		),
	voidedAt: z.string().nullable().describe("Fecha en que se anuló el pago, o null."),
});

export const expenseInputShape = {
	...ExpenseFieldsSchema.shape,
	amountMinor: ExpenseFieldsSchema.shape.amountMinor.describe(
		"Total en pesos CLP enteros, sin decimales; 1000 representa $1.000.",
	),
	expenseDate: ExpenseDateSchema.describe("Fecha del gasto en YYYY-MM-DD."),
	paidByParticipantId: ExpenseFieldsSchema.shape.paidByParticipantId.describe(
		"ID de quien pagó. Debe participar en divisiones abiertas.",
	),
	participantIds: ExpenseFieldsSchema.shape.participantIds.describe(
		"IDs de quienes reciben una parte; usa get_expense_reference_data.",
	),
	shareAllocations: ExpenseFieldsSchema.shape.shareAllocations.describe(
		"Obligatorio para custom/open: una entrada por participante; la suma debe igualar amountMinor. Omitir en equal.",
	),
};
