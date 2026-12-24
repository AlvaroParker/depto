import { z } from "zod";
import { ExpenseDateSchema } from "./expense";
import { BillKey, BillMonth, BillTarget } from "./household-bills";

const label = z
	.string()
	.trim()
	.min(1)
	.max(120)
	.regex(/^[^\p{Cc}\p{Cf}]+$/u);

export const BillObservationInput = z.strictObject({
	idempotencyKey: z
		.string()
		.trim()
		.min(1)
		.max(180)
		.describe(
			"Identificador estable de esta boleta en el origen. Reutilízalo en reintentos y correcciones. No incluyas credenciales.",
		),
	version: z
		.number()
		.int()
		.positive()
		.default(1)
		.describe(
			"Empieza en 1. Aumenta en uno solo para corregir la misma boleta. Al reintentar conserva la versión.",
		),
	providerName: label,
	reference: label.optional().describe("Folio o referencia breve para reconocer la boleta."),
	month: BillMonth.optional().describe(
		"Mes de facturación, si se conoce. Puede diferir del vencimiento.",
	),
	amountMinor: z
		.number()
		.int()
		.nonnegative()
		.describe("Monto de la boleta en pesos chilenos enteros."),
	dueDate: ExpenseDateSchema.optional(),
});

export type BillObservationInput = z.infer<typeof BillObservationInput>;

const observationId = z.uuid();
export const BillObservationReview = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("dismiss"), observationId }),
	BillTarget.extend({
		action: z.literal("apply"),
		observationId,
		replaceInvoice: z.boolean(),
		acknowledgePrevious: BillKey.strict().optional(),
	}).strict(),
]);
export type BillObservationReview = z.infer<typeof BillObservationReview>;

export interface BillObservation {
	id: string;
	version: number;
	providerName: string;
	reference: string | null;
	month: string | null;
	amountMinor: number;
	dueDate: string | null;
	receivedAt: string;
	clientName: string;
	submitterId: string;
	submitter: string;
	previous: (z.infer<typeof BillKey> & { label: string }) | null;
}

export interface AppliedNotice {
	ruleId: string;
	clientName: string;
	submitterId: string;
	submitter: string;
	reviewerId: string;
	reviewer: string;
	amountMinor: number;
	reviewedAt: string;
}

export interface BillNoticesInbox {
	items: BillObservation[];
	more: boolean;
	applied: AppliedNotice[];
}
