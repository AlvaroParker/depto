import { z } from "zod";
import { DEFAULT_CURRENCY, SUPPORTED_CURRENCIES } from "@/lib/const/currencies";
import {
	ExpenseDateSchema,
	ExpenseShareAllocationSchema,
	ExpenseSplitModeSchema,
	type ExpenseCreateInput,
	type ExpenseDetail,
	type ShareStatus,
} from "./expense";
import { AcknowledgedDuplicatesSchema, type PossibleDuplicateApiError } from "./expense-review";
import { ExpenseItemSchema } from "./itemization";
import type { Participant } from "./participant";
import { itemizationProblem, toItemizationInput } from "@/lib/util/receipt-lines";

const MAX_DRAFT_ITEMS = 300;
const MAX_DRAFT_PARTICIPANTS = 90;

const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const optionalText = (max: number) =>
	z
		.string()
		.trim()
		.max(max, `Usa hasta ${max} caracteres.`)
		.nullable()
		.transform((value) => value || null);
const participantIds = z
	.array(z.string().trim().min(1))
	.max(MAX_DRAFT_PARTICIPANTS, `El máximo es de ${MAX_DRAFT_PARTICIPANTS} participantes por gasto.`)
	.refine((ids) => new Set(ids).size === ids.length, "No repitas participantes.");

/** A receipt line still being written: the label, the amount, or its people may be missing. */
const DraftItemSchema = z.strictObject({
	id: z.string().trim().min(1).max(100).optional(),
	label: z.string().trim().max(200, "Usa hasta 200 caracteres.").default(""),
	netAmountMinor: amount.nullable().default(null),
	// Only lines with their own discount carry these two. Either may still be missing.
	originalAmountMinor: amount.nullable().optional(),
	lineDiscountMinor: amount.nullable().optional(),
	type: ExpenseItemSchema.shape.type,
	participantIds: participantIds.optional(),
});

const DraftItemizationSchema = z.strictObject({
	discountMinor: amount.nullable().default(null),
	items: z
		.array(DraftItemSchema)
		.max(MAX_DRAFT_ITEMS, "El máximo es de 300 líneas por boleta.")
		.refine((items) => {
			const ids = items.flatMap((item) => (item.id ? [item.id] : []));
			return new Set(ids).size === ids.length;
		}, "Los ID de las líneas deben ser únicos."),
});

/**
 * The fields a client may change. Each one is optional, and only the ones sent are replaced, so an
 * editor never erases fields it does not know about. Values may be incomplete or not add up:
 * ExpenseCreateInputSchema judges the whole draft when it is published.
 *
 * Objects are strict so a typo or a field from a newer client fails instead of being dropped.
 */
export const ExpenseDraftPatchSchema = z
	.strictObject({
		amountMinor: amount.nullable(),
		currency: z.enum(SUPPORTED_CURRENCIES),
		description: optionalText(2000),
		expenseDate: ExpenseDateSchema.nullable(),
		folio: optionalText(64),
		initialPaidParticipantIds: participantIds,
		itemization: DraftItemizationSchema.nullable(),
		kindId: optionalText(100),
		merchantName: optionalText(150),
		merchantRut: optionalText(16),
		name: optionalText(120),
		paidByParticipantId: optionalText(100),
		participantIds,
		receiptType: optionalText(50),
		sendEmailNotifications: z.boolean(),
		shareAllocations: z
			.array(ExpenseShareAllocationSchema)
			.max(MAX_DRAFT_PARTICIPANTS)
			.refine(
				(shares) =>
					new Set(shares.map(({ participantId }) => participantId)).size === shares.length,
				"Indica un solo monto por persona.",
			),
		splitMode: ExpenseSplitModeSchema,
	})
	.partial();

export type ExpenseDraftPatch = z.input<typeof ExpenseDraftPatchSchema>;
export type ExpenseDraftContent = Required<z.output<typeof ExpenseDraftPatchSchema>>;
export type DraftItemization = NonNullable<ExpenseDraftContent["itemization"]>;
export type DraftItem = DraftItemization["items"][number];

export const EMPTY_DRAFT_CONTENT: ExpenseDraftContent = {
	amountMinor: null,
	currency: DEFAULT_CURRENCY,
	description: null,
	expenseDate: null,
	folio: null,
	initialPaidParticipantIds: [],
	itemization: null,
	kindId: null,
	merchantName: null,
	merchantRut: null,
	name: null,
	paidByParticipantId: null,
	participantIds: [],
	receiptType: null,
	sendEmailNotifications: true,
	shareAllocations: [],
	splitMode: "equal",
};

export const ExpenseDraftVisibilitySchema = z.enum(["private", "household"]);
export type ExpenseDraftVisibility = z.infer<typeof ExpenseDraftVisibilitySchema>;

/** The version the client was looking at. A change is refused once it is no longer current. */
export const DraftVersionSchema = z.number().int().positive();

export const CreateDraftRequestSchema = z.strictObject({
	content: ExpenseDraftPatchSchema,
	idempotencyKey: z.string().trim().min(1).max(128).optional(),
});
export const SaveDraftRequestSchema = z.strictObject({
	content: ExpenseDraftPatchSchema,
	editId: z.uuid().optional(),
	version: DraftVersionSchema,
});
export const ShareDraftRequestSchema = z.strictObject({
	version: DraftVersionSchema,
	visibility: ExpenseDraftVisibilitySchema,
});
export const PublishDraftRequestSchema = z.strictObject({
	acknowledgedDuplicates: AcknowledgedDuplicatesSchema.default([]),
	version: DraftVersionSchema,
});

export type ExpenseDraftStatus = "open" | "published" | "discarded";

/** Someone the draft mentions. Former members keep their name here but block publication. */
export interface DraftParticipant extends Participant {
	active: boolean;
}

export interface ExpenseDraftSummary {
	amountMinor: number | null;
	creatorName: string;
	hasReceipt: boolean;
	id: string;
	isCreator: boolean;
	itemCount: number;
	name: string | null;
	updatedAt: string;
	updatedByName: string;
	visibility: ExpenseDraftVisibility;
}

export interface ExpenseDraft extends ExpenseDraftSummary {
	/** The creator, or an admin once the draft is shared. */
	canDiscard: boolean;
	content: ExpenseDraftContent;
	/** Present only on a revision written by this account with a client edit ID. */
	lastEditId?: string;
	participants: DraftParticipant[];
	publishedExpenseId: string | null;
	receipt: {
		contentType: string;
		filename: string;
		sizeBytes: number;
		/** Distinguishes replacement uploads, including ones with identical metadata. */
		uploadId?: string;
	} | null;
	status: ExpenseDraftStatus;
	version: number;
}

export interface DraftSharePreview {
	participant: Participant;
	shareAmountMinor: number;
	status: ShareStatus;
}

export type DraftErrors = Record<string, string[]>;

/** What publishing this version would record, or what is missing before it can be published. */
export type ExpenseDraftReview =
	{ ready: true; shares: DraftSharePreview[] } | { errors: DraftErrors; ready: false };

export interface ExpenseDraftResponse {
	draft: ExpenseDraft;
}

export interface ExpenseDraftDetailResponse extends ExpenseDraftResponse {
	review: ExpenseDraftReview;
}

export interface PublishDraftResponse {
	expense: ExpenseDetail | null;
	expenseId: string;
	replayed: boolean;
}

/** Conflict responses carry the current draft so a client can offer to reload or overwrite. */
export interface ExpenseDraftApiError extends PossibleDuplicateApiError {
	draft?: ExpenseDraft;
	expenseId?: string;
}

function missingFields(content: ExpenseDraftContent): DraftErrors {
	const errors: DraftErrors = {};
	if (!content.name) errors.name = ["Escribe un nombre para el gasto."];
	if (!content.amountMinor) errors.amountMinor = ["Indica el monto total."];
	if (!content.expenseDate) errors.expenseDate = ["Elige la fecha del gasto."];
	if (!content.kindId) errors.kindId = ["Elige una categoría."];
	if (!content.paidByParticipantId) errors.paidByParticipantId = ["Elige quién pagó."];
	if (content.participantIds.length === 0)
		errors.participantIds = ["Elige entre quiénes se divide."];
	if (content.itemization) {
		const problem = itemizationProblem(content.itemization);
		if (problem) errors.itemization = [problem];
		// This Worker cannot validate the newer fields. Keep the draft open until it can.
		if (content.itemization.items.some((item) => "product" in item && item.product))
			errors.itemization = [
				"Este borrador tiene detalles de productos de una versión más reciente. Sigue guardado. Vuelve a intentar publicarlo cuando se actualice la aplicación.",
			];
	}
	return errors;
}

/**
 * Turns a draft into the input the expense engine accepts, or lists what is missing. The result
 * still goes through ExpenseCreateInputSchema. When there are receipt lines they decide the split,
 * so a manual split left over from before is ignored.
 */
export function draftToExpenseInput(
	content: ExpenseDraftContent,
): { errors: DraftErrors } | { input: ExpenseCreateInput } {
	const errors = missingFields(content);
	if (Object.keys(errors).length > 0) return { errors };
	const { itemization, shareAllocations, splitMode, ...fields } = content;
	return {
		input: {
			...fields,
			amountMinor: fields.amountMinor!,
			expenseDate: fields.expenseDate!,
			kindId: fields.kindId!,
			name: fields.name!,
			paidByParticipantId: fields.paidByParticipantId!,
			...(itemization
				? { itemization: toItemizationInput(itemization) }
				: {
						...(splitMode === "equal" ? {} : { shareAllocations }),
						splitMode,
					}),
		},
	};
}

/** Every participant the draft would charge or credit. */
export function draftParticipantIds(content: ExpenseDraftPatch): string[] {
	return [
		...new Set([
			...(content.paidByParticipantId ? [content.paidByParticipantId] : []),
			...(content.participantIds ?? []),
			...(content.initialPaidParticipantIds ?? []),
			...(content.shareAllocations ?? []).map((allocation) => allocation.participantId),
			...(content.itemization?.items ?? []).flatMap((item) => item.participantIds ?? []),
		]),
	];
}

/** The page that shows, resumes, shares, and publishes a draft. After publishing it opens the expense. */
export function expenseDraftPath(draftId: string): string {
	return `/expenses/drafts/${encodeURIComponent(draftId)}`;
}

/** A link for outside the app. It selects the draft's household before opening the draft. */
export function expenseDraftReviewUrl(
	appBaseUrl: string,
	householdId: string,
	draftId: string,
): string {
	const query = new URLSearchParams({ household: householdId, next: expenseDraftPath(draftId) });
	return `${appBaseUrl.replace(/\/$/, "")}/households/open?${query}`;
}
