import { z } from "zod";
import type { ApiError } from "./api";
import { ExpenseFieldsSchema, type ExpensePatch } from "./expense";
import { ItemizationSchema, ParticipantIdsSchema } from "./itemization";
import { PRODUCT_PARTS } from "./product";
import type { StoredReceipt } from "./receipt";

/** What two expenses can have in common. Only facts both of them record are ever compared. */
export type DuplicateField =
	"amount" | "date" | "documentType" | "folio" | "merchant" | "name" | "rut";

/** The rule that found the match, as the database applies it. */
export const DuplicateReasonSchema = z.enum([
	"fiscal_identity",
	"merchant_date_total",
	"date_total",
]);

/**
 * high: same RUT, document type, and folio, which identifies one receipt.
 * medium: same merchant or name, on the same day, for the same total.
 * low: only the day and the total.
 */
export type DuplicateConfidence = "high" | "low" | "medium";

/** An active expense that may already record the purchase someone is about to add. */
export interface PossibleDuplicate {
	amountMinor: number;
	confidence: DuplicateConfidence;
	currency: string;
	different: DuplicateField[];
	expenseDate: string;
	expenseId: string;
	matched: DuplicateField[];
	merchantName: string | null;
	name: string;
	payerName: string;
	reason: z.infer<typeof DuplicateReasonSchema>;
	/** Null when the payer recorded the expense or the registrar is unknown. */
	registeredByName: string | null;
	version: number;
}

/**
 * The similar expenses the person has seen and decided are other purchases, as they were when shown.
 * Any other match stops the write: one recorded meanwhile, one that was edited, or one that now
 * matches for a different reason.
 */
export const AcknowledgedDuplicatesSchema = z
	.array(
		z.strictObject({
			expenseId: z.string().trim().min(1),
			reason: DuplicateReasonSchema,
			version: z.number().int().positive(),
		}),
	)
	.max(500);
export type AcknowledgedDuplicate = z.infer<typeof AcknowledgedDuplicatesSchema>[number];

/**
 * Sent next to the expense by clients that can show a review. Either field turns the check for
 * similar expenses on. Without them, creating an expense works as it always did.
 */
export const CreateExpenseOptionsSchema = z.object({
	acknowledgedDuplicates: AcknowledgedDuplicatesSchema.optional(),
	/** Repeating a request with the same key returns the expense already created. */
	idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

/** Only the roles refused for this purchase. Historical payers and recipients can differ. */
export interface UnavailableSelection {
	participantIds: string[];
	payerId?: string;
}

export interface ExpenseSelectionError extends ApiError {
	unavailable?: UnavailableSelection;
}

export interface PossibleDuplicateApiError extends ExpenseSelectionError {
	duplicates?: PossibleDuplicate[];
}

/** Edits from an unanswered write still matter if the user now restores the original value. */
const RevisitedFieldsSchema = z.strictObject({
	discount: z.boolean(),
	/** The base lines came from the unanswered write, rather than the expense as opened. */
	firstReceipt: z.literal(true).optional(),
	lineIds: z.array(z.string().trim().min(1).max(100)).max(600),
	productParts: z
		.array(
			z.strictObject({ lineId: z.string().trim().min(1).max(100), part: z.enum(PRODUCT_PARTS) }),
		)
		.max(600 * PRODUCT_PARTS.length)
		.optional(),
	participants: z.boolean(),
	payer: z.boolean(),
});
export type RevisitedFields = z.infer<typeof RevisitedFieldsSchema>;

/**
 * Only what the person changed. `division` always travels whole, because its fields only make sense
 * together: a total without its shares would silently redistribute money.
 */
export const ExpenseCorrectionSchema = z.strictObject({
	details: ExpenseFieldsSchema.pick({
		description: true,
		expenseDate: true,
		folio: true,
		kindId: true,
		merchantName: true,
		merchantRut: true,
		name: true,
		receiptType: true,
	}).partial(),
	division: ExpenseFieldsSchema.pick({
		amountMinor: true,
		currency: true,
		itemization: true,
		paidByParticipantId: true,
		participantIds: true,
		shareAllocations: true,
		splitMode: true,
	})
		.extend({
			/**
			 * The receipt as the person opened it. It tells the lines they changed from the ones someone
			 * else changed since, so both can be kept.
			 */
			opened: z
				.strictObject({
					itemization: ItemizationSchema,
					paidByParticipantId: z.string().trim().min(1),
					participantIds: ParticipantIdsSchema,
					revisit: RevisitedFieldsSchema.optional(),
				})
				.optional(),
		})
		.optional(),
});
export type ExpenseCorrection = z.infer<typeof ExpenseCorrectionSchema>;

export const ExpenseReviewRequestSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("correct"),
		changes: ExpenseCorrectionSchema,
		/** The version on the person's screen when they started editing. */
		openedVersion: z.number().int().positive().optional(),
	}),
	z.strictObject({ action: z.literal("delete") }),
]);

export interface ReceiptLineFacts {
	charge: boolean;
	productDescription?: string;
	id: string;
	label: string;
	/** The line's own offer, already subtracted from what it costs. */
	lineDiscountMinor: number;
	/** The printed price, before the offer. */
	priceMinor: number;
	/** Null when the line goes to everyone on the receipt. */
	recipientIds: string[] | null;
}

/** What an expense says at one point in time, ready to compare with another version of it. */
export interface ExpenseFacts {
	amountMinor: number;
	attachment: StoredReceipt | null;
	currency: string;
	description: string | null;
	expenseDate: string;
	kindName: string;
	merchantName: string | null;
	merchantRut: string | null;
	name: string;
	payerId: string;
	payerName: string;
	people: Array<{
		id: string;
		name: string;
		/** Payments alone, excluding any non-cash offset. */
		paidMinor: number;
		settledMinor?: number;
		/** Only the file on this share, never the proof of a separate transfer. */
		proof?: StoredReceipt | null;
		shareMinor: number;
	}>;
	/** Receipt lines, when they decide the split. */
	receiptLines: {
		discountMinor: number;
		lines: ReceiptLineFacts[];
		recipientIds: string[];
	} | null;
	splitLabel: string;
}

/** Someone whose part, payment, or balance changes. Everyone else is left out of a review. */
export interface PersonImpact {
	/** False for someone who left the household. */
	active: boolean;
	balanceAfterMinor: number;
	/** What they are owed minus what they owe, across every active expense of the household. */
	balanceBeforeMinor: number;
	/** Set when someone who still owes their part would owe it to a different person. */
	creditorChange: { after: string; before: string | null } | null;
	id: string;
	isViewer: boolean;
	name: string;
	/** Surplus from an edit, or the payment affected by a deletion. */
	paymentMinor: number;
	proofFilename?: string;
	/** The new share has no proof. The transfer history retains the existing file. */
	proofRemoved: boolean;
	/** Null when the person has no part in that version of the expense. */
	shareAfterMinor: number | null;
	shareBeforeMinor: number | null;
}

export interface ExpenseCorrectionReview {
	after: ExpenseFacts;
	/** The stored file, to name it when a replacement is uploaded. A correction never changes it. */
	attachment: StoredReceipt | null;
	before: ExpenseFacts;
	/** Exactly what to send back to save what was reviewed, together with `version`. */
	input: ExpensePatch;
	people: PersonImpact[];
	resetsPayments: boolean;
	/** The current version already says this, for example after a retry whose answer was lost. */
	unchanged: boolean;
	version: number;
}

/**
 * `VERSION_CONFLICT` from a correction review: the expense changed since it was opened and what the
 * person wrote can no longer be applied to it. `before` is the expense as it is stored now.
 */
export interface CorrectionConflictApiError extends ExpenseSelectionError {
	before?: ExpenseFacts;
	version?: number;
}

export interface ExpenseDeletionReview {
	before: ExpenseFacts;
	people: PersonImpact[];
	version: number;
}
