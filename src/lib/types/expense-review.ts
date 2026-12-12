import { z } from "zod";
import type { ApiError } from "./api";
import { ExpenseFieldsSchema, type ExpensePatch } from "./expense";

/** What two expenses can have in common. Only facts both of them record are ever compared. */
export type DuplicateField =
	"amount" | "date" | "documentType" | "folio" | "merchant" | "name" | "rut";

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
	different: DuplicateField[];
	expenseDate: string;
	expenseId: string;
	matched: DuplicateField[];
	merchantName: string | null;
	name: string;
	payerName: string;
	registeredByName: string | null;
}

/**
 * The similar expenses the person has seen and decided are other purchases. Any other match stops
 * the write, so a purchase someone else records meanwhile is still shown.
 */
export const AcknowledgedDuplicateIdsSchema = z.array(z.string().trim().min(1)).max(500);

/**
 * Sent next to the expense by clients that can show a review. Either field turns the check for
 * similar expenses on. Without them, creating an expense works as it always did.
 */
export const CreateExpenseOptionsSchema = z.object({
	acknowledgedDuplicateIds: AcknowledgedDuplicateIdsSchema.optional(),
	/** Repeating a request with the same key returns the expense already created. */
	idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

export interface PossibleDuplicateApiError extends ApiError {
	duplicates?: PossibleDuplicate[];
}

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
	}).optional(),
});
export type ExpenseCorrection = z.infer<typeof ExpenseCorrectionSchema>;

export const ExpenseReviewRequestSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("correct"), changes: ExpenseCorrectionSchema }),
	z.strictObject({ action: z.literal("delete") }),
]);

/** What an expense says at one point in time, ready to compare with another version of it. */
export interface ExpenseFacts {
	amountMinor: number;
	currency: string;
	description: string | null;
	expenseDate: string;
	kindName: string;
	merchantName: string | null;
	name: string;
	payerName: string;
	people: Array<{ id: string; name: string; paidMinor: number; shareMinor: number }>;
	splitLabel: string;
}

/** Someone whose part, payment, or balance changes. Everyone else is left out of a review. */
export interface PersonImpact {
	/** False for someone who left the household. They cannot record a payment again. */
	active: boolean;
	balanceAfterMinor: number;
	/** What they are owed minus what they owe, across every active expense of the household. */
	balanceBeforeMinor: number;
	/** Set when someone who still owes their part would owe it to a different person. */
	creditorChange: { after: string; before: string | null } | null;
	id: string;
	isViewer: boolean;
	name: string;
	/** Recorded payments that a correction reverses, or that a deletion stops counting. */
	paymentMinor: number;
	proofRemoved: boolean;
	/** Null when the person has no part in that version of the expense. */
	shareAfterMinor: number | null;
	shareBeforeMinor: number | null;
}

export interface ExpenseCorrectionReview {
	after: ExpenseFacts;
	before: ExpenseFacts;
	/** Exactly what to send back to save what was reviewed, together with `version`. */
	input: ExpensePatch;
	people: PersonImpact[];
	resetsPayments: boolean;
	/** The current version already says this, for example after a retry whose answer was lost. */
	unchanged: boolean;
	version: number;
}

export interface ExpenseDeletionReview {
	before: ExpenseFacts;
	people: PersonImpact[];
	version: number;
}
