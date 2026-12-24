import "server-only";

import { linkPublishedDraft } from "@/lib/db/bill-links";
import { getBindings } from "@/lib/db/bindings";
import {
	createExpenseDraft,
	type CreateDraftOutcome,
	discardExpenseDraft,
	type DraftActor,
	type DraftRefusal,
	draftRefusal,
	findDraftParticipants,
	findExpenseDraft,
	findInvalidDraftReferences,
	isReceiptObjectReferenced,
	preparePublishedDraft,
	type SaveDraftOutcome,
	saveExpenseDraft,
	setExpenseDraftReceipt,
	type StoredDraft,
} from "@/lib/db/expense-drafts";
import { findExpenseById, previewExpenseCreation } from "@/lib/db/expenses";
import { findExpenseKindById } from "@/lib/db/expense-kinds";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import {
	createReviewedExpenseForActor,
	findPossibleDuplicates,
	reviewNewExpenseParticipants,
} from "@/lib/services/expense-review";
import type { ExpenseEmailConfig } from "@/lib/email/expense-created";
import type { AuthenticatedActor } from "@/lib/types/actor";
import { type ExpenseCreateInput, ExpenseCreateInputSchema } from "@/lib/types/expense";
import type { ExpenseDetail } from "@/lib/types/expense";
import {
	type DraftErrors,
	draftParticipantIds,
	draftToExpenseInput,
	EMPTY_DRAFT_CONTENT,
	type ExpenseDraft,
	type ExpenseDraftContent,
	type ExpenseDraftReview,
	type ExpenseDraftVisibility,
} from "@/lib/types/expense-draft";
import type { AcknowledgedDuplicate, PossibleDuplicate } from "@/lib/types/expense-review";
import { withLineIds } from "@/lib/util/draft-lines";
import {
	DEBT_FIELDS,
	draftShares,
	paidWithoutAmountError,
	unsettledMarks,
} from "@/lib/util/expense-shares";
import { formatMoney } from "@/lib/util/format";
import { participantNames } from "@/lib/util/participant-names";
import {
	createReceiptObjectKey,
	validateReceiptMetadata,
	validateReceiptSignature,
} from "@/lib/util/receipts";

/** Well under the D1 row limit, and far above a 300-line receipt with per-line people. */
const MAX_CONTENT_BYTES = 500_000;

export interface DraftDependencies {
	database: D1Database;
	email?: ExpenseEmailConfig & { fetcher?: typeof fetch };
	receipts: R2Bucket;
}

function boundDependencies(): DraftDependencies {
	const bindings = getBindings();
	return { database: bindings.DB, receipts: bindings.RECEIPTS };
}

type DraftInvalid = { errors: DraftErrors; kind: "invalid" };
type DraftStorageError = { kind: "storage_error" };

async function findContentErrors(
	content: Partial<ExpenseDraftContent>,
	actor: DraftActor,
	database: D1Database,
): Promise<DraftErrors> {
	if (new TextEncoder().encode(JSON.stringify(content)).byteLength > MAX_CONTENT_BYTES)
		return { form: ["El borrador es demasiado grande. Quita algunas líneas."] };
	return findInvalidDraftReferences(database, actor.householdId, content);
}

export async function createDraftForActor(
	actor: DraftActor,
	content: Partial<ExpenseDraftContent>,
	idempotencyKey?: string,
	{ database }: Pick<DraftDependencies, "database"> = boundDependencies(),
): Promise<CreateDraftOutcome | DraftInvalid | DraftStorageError> {
	try {
		const errors = await findContentErrors(content, actor, database);
		if (Object.keys(errors).length > 0) return { errors, kind: "invalid" };
	} catch {
		return { kind: "storage_error" };
	}
	const creation = idempotencyKey
		? { hash: await sha256Base64Url(JSON.stringify(content)), key: idempotencyKey }
		: null;
	const itemization = content.itemization && {
		...content.itemization,
		items: withLineIds(content.itemization.items),
	};
	const result = await createExpenseDraft(
		actor,
		{ ...EMPTY_DRAFT_CONTENT, ...content, ...(itemization ? { itemization } : {}) },
		creation,
		database,
	);
	return result.err ? { kind: "storage_error" } : result.val;
}

/** The change moves a part someone is marked as having paid, and did not say who has paid now. */
export type DraftPaymentDoubt = {
	draft: ExpenseDraft;
	errors: DraftErrors;
	kind: "payment_confirmation_required";
};

/** A version never changes, so what is decided here still holds when the save names it. */
async function findPaymentDoubt(
	actor: DraftActor,
	id: string,
	patch: Partial<ExpenseDraftContent>,
	version: number,
	database: D1Database,
): Promise<DraftPaymentDoubt | null> {
	if (patch.initialPaidParticipantIds || !DEBT_FIELDS.some((field) => field in patch)) return null;
	const found = await findExpenseDraft(actor, id, database);
	if (found.err) throw found.val.cause;
	// The save itself explains why it cannot change this draft.
	if (!found.val || draftRefusal(found.val, version)) return null;
	const { draft } = found.val;
	if (draft.content.initialPaidParticipantIds.length === 0) return null;
	const next = { ...draft.content, ...patch };
	const people = await findDraftParticipants(
		database,
		actor.householdId,
		[...new Set([...draftParticipantIds(draft.content), ...draftParticipantIds(next)])],
		{ includeActive: true },
	);
	const marks = unsettledMarks(
		draft.content,
		next,
		people.map((person) => person.id),
	);
	if (marks.length === 0) return null;
	const names = participantNames(people);
	const payer = next.paidByParticipantId && names.get(next.paidByParticipantId);
	const previousPayer =
		draft.content.paidByParticipantId && names.get(draft.content.paidByParticipantId);
	const payerChanged = draft.content.paidByParticipantId !== next.paidByParticipantId;
	const messages = marks.map(({ nextAmountMinor, participantId, previousAmountMinor }) => {
		const paid = previousAmountMinor === null ? "" : ` (${formatMoney(previousAmountMinor)})`;
		const to = payerChanged && previousPayer ? ` a ${previousPayer}` : "";
		const before = `La parte de ${names.get(participantId)}${paid} estaba marcada como pagada${to}.`;
		if (next.paidByParticipantId === participantId)
			return `${before} Ahora esa misma persona pagó el gasto. Quita su marca.`;
		const creditor = !payer
			? " Falta indicar quién pagó el gasto."
			: payerChanged
				? ` Ahora el gasto lo pagó ${payer}.`
				: "";
		const change = `${before}${creditor}`;
		if (nextAmountMinor === null)
			return `${change} La nueva parte aún no se puede calcular. Completa la división o quita su marca.`;
		const amount = `La nueva parte es de ${formatMoney(nextAmountMinor)}.`;
		if (nextAmountMinor === 0) return `${change} ${amount} Quita su marca.`;
		return payer
			? `${change} ${amount} Confirma si ya le pagó a ${payer}.`
			: `${change} ${amount} Indica a quién le pagó o quita su marca.`;
	});
	return {
		draft,
		errors: { initialPaidParticipantIds: messages },
		kind: "payment_confirmation_required",
	};
}

/**
 * `visibility` changes who can see the draft in the same write. Only its creator may send it.
 *
 * Changing the parts of a receipt someone is marked as having paid also requires
 * `initialPaidParticipantIds`, to confirm or clear those payments.
 */
export async function saveDraftForActor(
	actor: DraftActor,
	id: string,
	patch: Partial<ExpenseDraftContent>,
	version: number,
	{ database = getBindings().DB, editId }: { database?: D1Database; editId?: string } = {},
	visibility?: ExpenseDraftVisibility,
): Promise<DraftInvalid | DraftPaymentDoubt | DraftStorageError | SaveDraftOutcome> {
	try {
		const errors = await findContentErrors(patch, actor, database);
		if (Object.keys(errors).length > 0) return { errors, kind: "invalid" };
		const doubt = await findPaymentDoubt(actor, id, patch, version, database);
		if (doubt) return doubt;
	} catch {
		return { kind: "storage_error" };
	}
	const result = await saveExpenseDraft(actor, id, patch, version, database, editId, visibility);
	return result.err ? { kind: "storage_error" } : result.val;
}

type DraftEvaluation = { errors: DraftErrors } | { input: ExpenseCreateInput };

/** Applies the same rules as a new expense, after the checks only an unfinished draft needs. */
async function evaluateDraft(
	content: ExpenseDraftContent,
	householdId: string,
	database: D1Database,
): Promise<DraftEvaluation> {
	const converted = draftToExpenseInput(content);
	const errors: DraftErrors = "errors" in converted ? { ...converted.errors } : {};

	const participants = await reviewNewExpenseParticipants(content, householdId, database);
	const { names, people } = participants;
	Object.assign(errors, participants.errors);

	if (content.kindId) {
		const kind = await findExpenseKindById(householdId, content.kindId, database);
		if (kind.err) throw kind.val.cause;
		if (!kind.val) errors.kindId = ["Esa categoría ya no existe. Elige otra."];
	}
	if ("errors" in converted || Object.keys(errors).length > 0) return { errors };

	const parsed = ExpenseCreateInputSchema.safeParse(converted.input);
	for (const issue of parsed.error?.issues ?? [])
		(errors[String(issue.path[0] ?? "form")] ??= []).push(issue.message);
	// A small total can leave someone with $0 after the split, even when nobody wrote that amount.
	const shares = draftShares(
		content,
		people.map((person) => person.id),
	);
	const paidWithoutAmount = people.filter(
		(person) =>
			person.id !== content.paidByParticipantId &&
			content.initialPaidParticipantIds.includes(person.id) &&
			shares[person.id] === 0,
	);
	if (paidWithoutAmount.length > 0)
		errors.initialPaidParticipantIds = paidWithoutAmount.map(({ id, name }) =>
			paidWithoutAmountError(names.get(id) ?? name),
		);
	return parsed.success && Object.keys(errors).length === 0 ? { input: parsed.data } : { errors };
}

export async function reviewExpenseDraft(
	draft: ExpenseDraft,
	householdId: string,
	{ database }: Pick<DraftDependencies, "database"> = boundDependencies(),
): Promise<DraftStorageError | ExpenseDraftReview> {
	try {
		const evaluated = await evaluateDraft(draft.content, householdId, database);
		if ("errors" in evaluated) return { errors: evaluated.errors, ready: false };
		const shares = await previewExpenseCreation(householdId, evaluated.input, database);
		return shares.err ? { kind: "storage_error" } : { ready: true, shares: shares.val };
	} catch {
		return { kind: "storage_error" };
	}
}

/** Expenses that publishing this draft would stop to ask about. Empty while it is unfinished. */
export async function findDraftDuplicates(
	draft: ExpenseDraft,
	householdId: string,
	{ database }: Pick<DraftDependencies, "database"> = boundDependencies(),
): Promise<PossibleDuplicate[] | null> {
	try {
		const evaluated = await evaluateDraft(draft.content, householdId, database);
		if ("errors" in evaluated) return [];
		return await findPossibleDuplicates(householdId, evaluated.input, [], database);
	} catch {
		return null;
	}
}

export type PublishDraftOutcome =
	| DraftInvalid
	| DraftRefusal
	| DraftStorageError
	/** Published from a different version than the one the actor reviewed. */
	| { expenseId: string; kind: "already_published" }
	/** Nothing was published, because nobody has reviewed these similar expenses yet. */
	| { duplicates: PossibleDuplicate[]; kind: "possible_duplicate" }
	/** `expense` is null only when a replay finds that the expense was deleted afterwards. */
	| {
			expense: ExpenseDetail | null;
			expenseId: string;
			kind: "published";
			/** Present only on the attempt that created the expense, the only one that sends emails. */
			notification?: "failed" | "sent" | "skipped";
			replayed: boolean;
	  };

async function resolveSettledDraft(
	stored: StoredDraft | null,
	expectedVersion: number,
	householdId: string,
	database: D1Database,
): Promise<PublishDraftOutcome | null> {
	const expenseId = stored?.draft.publishedExpenseId;
	if (!expenseId) return draftRefusal(stored, expectedVersion);
	// Publishing takes the draft from the reviewed version to the next one and then freezes it.
	if (stored.draft.version !== expectedVersion + 1) return { expenseId, kind: "already_published" };
	const expense = await findExpenseById(householdId, expenseId, database);
	if (expense.err) return { kind: "storage_error" };
	return { expense: expense.val, expenseId, kind: "published", replayed: true };
}

/**
 * Publishes the version the actor reviewed as a real expense, exactly once.
 *
 * The expense, its shares, its file, the retry record, and the closed draft commit together. A
 * retry, or a second person publishing the same version, gets the expense already created. A
 * purchase similar to one already recorded waits until the actor has reviewed that one.
 */
export async function publishDraftForActor(
	actor: AuthenticatedActor,
	id: string,
	version: number,
	dependencies: DraftDependencies = boundDependencies(),
	acknowledgedDuplicates: AcknowledgedDuplicate[] = [],
): Promise<PublishDraftOutcome> {
	const { database, email } = dependencies;
	const found = await findExpenseDraft(actor, id, database);
	if (found.err) return { kind: "storage_error" };
	const settled = await resolveSettledDraft(found.val, version, actor.householdId, database);
	if (settled) return settled;

	const { draft, receipt } = found.val!;
	let evaluated: DraftEvaluation;
	try {
		evaluated = await evaluateDraft(draft.content, actor.householdId, database);
	} catch {
		return { kind: "storage_error" };
	}
	if ("errors" in evaluated) return { errors: evaluated.errors, kind: "invalid" };

	const created = await createReviewedExpenseForActor(
		evaluated.input,
		actor,
		{ idempotencyKey: id, requestHash: `version:${version}`, toolName: "publish_expense_draft" },
		acknowledgedDuplicates,
		{ database, email },
		{
			receipt,
			statements: (expenseId) => [
				preparePublishedDraft(database, actor, id, version, expenseId),
				linkPublishedDraft(database, id, expenseId, {
					at: new Date().toISOString(),
					userId: actor.userId,
				}),
			],
		},
	);
	if (created.kind === "created") {
		return {
			expense: created.expense,
			expenseId: created.expense.id,
			kind: "published",
			notification: created.notification,
			replayed: false,
		};
	}
	if (created.kind === "invalid_payment") {
		return { kind: "invalid", errors: { initialPaidParticipantIds: [created.message] } };
	}
	// Nothing was written by this attempt. The draft itself says whether someone else got there
	// first, changed it, or discarded it in the meantime.
	const current = await findExpenseDraft(actor, id, database);
	if (current.err) return { kind: "storage_error" };
	const outcome = await resolveSettledDraft(current.val, version, actor.householdId, database);
	if (outcome) return outcome;
	return created.kind === "possible_duplicate" || created.kind === "invalid"
		? created
		: { kind: "storage_error" };
}

/**
 * Deletes an object only after the database confirms that no draft or expense uses it. When that
 * cannot be confirmed the object stays, because a leftover file is safer than a lost one.
 */
async function deleteUnreferencedReceipt(
	objectKey: string,
	{ database, receipts }: DraftDependencies,
): Promise<void> {
	const referenced = await isReceiptObjectReferenced(objectKey, database);
	if (referenced.err || referenced.val) return;
	await receipts.delete(objectKey).catch(() => undefined);
}

type ReceiptChangeOutcome = DraftStorageError | SaveDraftOutcome;

async function changeDraftReceipt(
	actor: DraftActor,
	id: string,
	version: number,
	dependencies: DraftDependencies,
	upload: { bytes: Uint8Array; contentType: string; filename: string } | null,
): Promise<ReceiptChangeOutcome> {
	const { database, receipts } = dependencies;
	const found = await findExpenseDraft(actor, id, database);
	if (found.err) return { kind: "storage_error" };
	const refusal = draftRefusal(found.val, version);
	if (refusal) return refusal;
	const previousKey = found.val!.receipt?.objectKey;

	let receipt = null;
	if (upload) {
		const metadata = validateReceiptMetadata({ ...upload, sizeBytes: upload.bytes.byteLength });
		validateReceiptSignature(upload.bytes, metadata.contentType);
		receipt = { ...metadata, objectKey: createReceiptObjectKey(id, metadata.contentType) };
		try {
			await receipts.put(receipt.objectKey, upload.bytes, {
				httpMetadata: { contentType: metadata.contentType },
			});
		} catch {
			await deleteUnreferencedReceipt(receipt.objectKey, dependencies);
			return { kind: "storage_error" };
		}
	}
	const result = await setExpenseDraftReceipt(actor, id, receipt, version, database);
	// A timeout can precede the commit. Only a definite refusal rules out a future reference
	// to the new upload. The previous key can be retired once nothing points to it.
	if (receipt && result.ok && result.val.kind !== "updated")
		await deleteUnreferencedReceipt(receipt.objectKey, dependencies);
	if (previousKey) await deleteUnreferencedReceipt(previousKey, dependencies);
	return result.err ? { kind: "storage_error" } : result.val;
}

/** Throws when the bytes are not an accepted file, like the expense receipt validators. */
export function attachDraftReceipt(
	actor: DraftActor,
	id: string,
	version: number,
	file: { bytes: Uint8Array; contentType: string; filename: string },
	dependencies: DraftDependencies = boundDependencies(),
): Promise<ReceiptChangeOutcome> {
	return changeDraftReceipt(actor, id, version, dependencies, file);
}

export function removeDraftReceipt(
	actor: DraftActor,
	id: string,
	version: number,
	dependencies: DraftDependencies = boundDependencies(),
): Promise<ReceiptChangeOutcome> {
	return changeDraftReceipt(actor, id, version, dependencies, null);
}

export async function discardDraftForActor(
	actor: DraftActor,
	id: string,
	version: number,
	dependencies: DraftDependencies = boundDependencies(),
): Promise<DraftRefusal | DraftStorageError | { kind: "discarded" }> {
	const { database } = dependencies;
	const found = await findExpenseDraft(actor, id, database);
	if (found.err) return { kind: "storage_error" };
	if (found.val?.draft.status === "discarded") return { kind: "discarded" };
	const refusal = draftRefusal(found.val, version);
	if (refusal) return refusal;
	const result = await discardExpenseDraft(actor, id, version, database);
	const objectKey = found.val!.receipt?.objectKey;
	if (objectKey) await deleteUnreferencedReceipt(objectKey, dependencies);
	if (result.err) return { kind: "storage_error" };
	return result.val.kind === "updated" ? { kind: "discarded" } : result.val;
}
