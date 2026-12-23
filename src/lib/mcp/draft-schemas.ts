import { z } from "zod";
import { ExpenseDateSchema, ExpenseShareAllocationSchema } from "@/lib/types/expense";
import {
	type ExpenseDraft,
	ExpenseDraftPatchSchema,
	ExpenseDraftVisibilitySchema,
} from "@/lib/types/expense-draft";
import { StoredDraftProductSchema } from "@/lib/types/product";
import {
	type DuplicateConfidence,
	type DuplicateField,
	DuplicateReasonSchema,
} from "@/lib/types/expense-review";
import { FileMetadataSchema, ParticipantSchema } from "./schemas";

const money = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const { shape } = ExpenseDraftPatchSchema;

/** The same strict content the web app saves, described for an assistant. */
export const DraftContentInputSchema = ExpenseDraftPatchSchema.extend({
	amountMinor: shape.amountMinor.describe("Total en pesos CLP enteros; 1000 representa $1.000."),
	expenseDate: shape.expenseDate.describe("Fecha del gasto en YYYY-MM-DD."),
	initialPaidParticipantIds: shape.initialPaidParticipantIds.describe(
		"Reemplaza la lista de quienes ya pagaron su parte. Al publicar se registra una transferencia nueva por persona. Omite los pagos ya registrados para aplicarlos después. Si el gasto tiene líneas, o pasa a tenerlas o dejarlas, y cambia quien pagó o la parte de alguien de la lista, debes enviarla de nuevo después de preguntar al usuario.",
	),
	itemization: shape.itemization.describe(
		"Líneas del recibo. Reemplaza la lista completa y conserva el id de las líneas existentes. netAmountMinor es el precio final. Sin oferta, omite originalAmountMinor y lineDiscountMinor. Si hay descuento, indica el precio impreso y el descuento en esos campos. Con un neto informado, originalAmountMinor=null deja el precio pendiente. type=charge marca despacho, propina u otro cargo. Si omites product se conservan los detalles de la línea. Usa product=null para quitarlos. participantIds por línea sustituye a los del gasto. discountMinor es el descuento global. Con líneas se ignoran splitMode y shareAllocations. Usa null para quitar las líneas.",
	),
	kindId: shape.kindId.describe("ID de categoría de get_expense_reference_data."),
	paidByParticipantId: shape.paidByParticipantId.describe("ID de quien pagó."),
	participantIds: shape.participantIds.describe("IDs de quienes reciben una parte."),
	sendEmailNotifications: shape.sendEmailNotifications.describe(
		"Si publicar envía avisos por correo. Por defecto, true.",
	),
	shareAllocations: shape.shareAllocations.describe(
		"Lista de { participantId, shareAmountMinor } para custom u open. Para usar una división guardada, pide list_split_presets con el mismo amountMinor y copia en content los tres campos de allocation: participantIds, splitMode y shareAllocations. Solo se aplican sin líneas: envía itemization=null si el borrador las tiene.",
	),
}).describe("Solo se reemplazan los campos enviados. Pueden quedar incompletos hasta publicar.");

const DraftItemSchema = z.object({
	id: z.string().optional(),
	label: z.string(),
	lineDiscountMinor: money.nullable().optional(),
	netAmountMinor: money.nullable(),
	originalAmountMinor: money.nullable().optional(),
	participantIds: z.array(z.string()).optional(),
	product: StoredDraftProductSchema.nullable().optional(),
	type: z.enum(["product", "charge"]).optional(),
});

/** Parsing with these schemas also drops fields that a newer version of the app may have stored. */
const DraftContentSchema = z.object({
	amountMinor: money.nullable(),
	currency: z.string(),
	description: z.string().nullable(),
	expenseDate: z.string().nullable(),
	folio: z.string().nullable(),
	initialPaidParticipantIds: z.array(z.string()),
	itemization: z
		.object({ discountMinor: money.nullable(), items: z.array(DraftItemSchema) })
		.nullable(),
	kindId: z.string().nullable(),
	merchantName: z.string().nullable(),
	merchantRut: z.string().nullable(),
	name: z.string().nullable(),
	paidByParticipantId: z.string().nullable(),
	participantIds: z.array(z.string()),
	receiptType: z.string().nullable(),
	sendEmailNotifications: z.boolean(),
	shareAllocations: z.array(ExpenseShareAllocationSchema),
	splitMode: z.enum(["equal", "custom", "open"]),
});

const reviewUrl = z
	.string()
	.describe(
		"Enlace privado para revisar el borrador en Depto. Pide iniciar sesión, abre la casa correcta y no da acceso por sí mismo.",
	);

export const DraftSummarySchema = z.object({
	amountMinor: money.nullable(),
	creatorName: z.string(),
	hasReceipt: z.boolean(),
	id: z.string(),
	isCreator: z.boolean(),
	itemCount: z.number().int(),
	name: z.string().nullable(),
	reviewUrl,
	updatedAt: z.string(),
	updatedByName: z.string(),
	visibility: ExpenseDraftVisibilitySchema,
});

export const DraftSchema = DraftSummarySchema.extend({
	canDiscard: z.boolean(),
	content: DraftContentSchema,
	participants: z.array(
		ParticipantSchema.extend({
			active: z
				.boolean()
				.describe(
					"false si ya no está en la casa. No puede participar en el gasto que se publique.",
				),
		}),
	),
	publishedExpenseId: z.string().nullable(),
	receipt: FileMetadataSchema.nullable(),
	status: z.enum(["open", "published", "discarded"]),
	version: z
		.number()
		.int()
		.positive()
		.describe("Envíala en el siguiente cambio o al publicar lo que el usuario revisó."),
});

/** The exact amounts publishing this version would record, or what is missing before it can be. */
export const DraftReviewSchema = z.object({
	issues: z.array(z.object({ message: z.string(), path: z.string() })),
	ready: z.boolean(),
	shares: z.array(
		z.object({
			participant: ParticipantSchema,
			shareAmountMinor: money,
			status: z.enum(["settled", "pending", "paid"]),
		}),
	),
});

const duplicateField = z.enum([
	"amount",
	"date",
	"documentType",
	"folio",
	"merchant",
	"name",
	"rut",
] satisfies [DuplicateField, ...DuplicateField[]]);

export const DraftDuplicateSchema = z.object({
	amountMinor: money,
	currency: z.string(),
	confidence: z.enum(["high", "medium", "low"] satisfies [
		DuplicateConfidence,
		...DuplicateConfidence[],
	]),
	different: z.array(duplicateField),
	expenseDate: z.string(),
	expenseId: z.string(),
	matched: z.array(duplicateField),
	merchantName: z.string().nullable(),
	name: z.string(),
	payerName: z.string(),
	reason: DuplicateReasonSchema,
	registeredByName: z.string().nullable(),
	version: z.number().int().positive(),
});

export function toDraftDto(draft: ExpenseDraft, url: string) {
	return DraftSchema.parse({ ...draft, reviewUrl: url });
}

export const PresetQuerySchema = z.object({
	amountMinor: money
		.positive()
		.optional()
		.describe("Total en pesos CLP. Con este dato cada división incluye allocation."),
	expenseDate: ExpenseDateSchema.optional(),
	kindId: z.string().trim().min(1).optional(),
	merchantName: z.string().trim().min(1).max(150).optional(),
	name: z.string().trim().min(1).max(120).optional(),
	paidByParticipantId: z.string().trim().min(1).optional(),
	ruleKey: z.string().trim().min(1).optional().describe("Regla recurrente explícita, si aplica."),
});

export const PresetSchema = z.object({
	allocation: z
		.object({
			participantIds: z.array(z.string()),
			shareAllocations: z.array(ExpenseShareAllocationSchema),
			splitMode: z.literal("custom"),
		})
		.optional()
		.describe(
			"Partes en pesos para amountMinor. Copia los tres campos, participantIds, splitMode y shareAllocations, en content de un borrador o en los datos de create_expense.",
		),
	allocationError: z.string().optional(),
	available: z.boolean().describe("false si incluye a alguien que ya no está en la casa."),
	defaults: z.object({
		household: z.boolean().optional(),
		kindId: z.string().optional(),
		merchantName: z.string().optional(),
		ruleKey: z.string().optional(),
	}),
	id: z.string(),
	members: z.array(
		z.object({
			active: z.boolean(),
			name: z.string(),
			participantId: z.string(),
			value: money.nullable(),
		}),
	),
	method: z
		.enum(["equal", "percentage", "weight", "fixed"])
		.describe(
			"Significado de value: equal, siempre null; percentage, puntos básicos que suman 10000; weight, peso relativo; fixed, pesos CLP, y null reparte el resto.",
		),
	name: z.string(),
	version: z.number().int().positive(),
});
