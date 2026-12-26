import { Err, Ok, type Result } from "ts-results";
import { apiRequest } from "@/lib/api/client";
import { sendReceiptFile } from "@/lib/api/receipts";
import {
	type DraftItemization,
	EMPTY_DRAFT_CONTENT,
	type ExpenseDraft,
	type ExpenseDraftApiError,
	type ExpenseDraftPatch,
	type ExpenseDraftResponse,
	type ExpenseDraftVisibility,
	type PublishDraftResponse,
} from "@/lib/types/expense-draft";
import type { AcknowledgedDuplicate } from "@/lib/types/expense-review";
import { compactProduct } from "@/lib/types/product";
import { sameItemization } from "@/lib/util/draft-lines";

type DraftResult<T> = Promise<Result<T, ExpenseDraftApiError>>;

// A gateway can return a successful status without the server's JSON. Keep
// the original key or edit ID until we can identify the saved revision.
function returnedDraft(draft?: ExpenseDraft): boolean {
	return Boolean(
		draft?.id &&
		Number.isSafeInteger(draft.version) &&
		draft.version > 0 &&
		Array.isArray(draft.content?.participantIds) &&
		Array.isArray(draft.content.initialPaidParticipantIds) &&
		Array.isArray(draft.content.shareAllocations) &&
		Array.isArray(draft.participants),
	);
}

function nextRevision(response: ExpenseDraftResponse, id: string, version: number): boolean {
	const draft = response?.draft;
	return returnedDraft(draft) && draft.id === id && draft.version === version + 1;
}

function unconfirmed(message: string) {
	return Err({ code: "NETWORK_ERROR", message });
}

function draftUrl(id: string, action = ""): string {
	return `/api/expense-drafts/${encodeURIComponent(id)}${action}`;
}

export function draftReceiptUrl(id: string): string {
	return draftUrl(id, "/receipt");
}

export interface CreatedDraft extends ExpenseDraftResponse {
	/** Nobody has touched it but this form. Only then may a file be attached without asking. */
	untouched: boolean;
	/** The draft holds, or once held, what was sent. Otherwise `content` was not saved anywhere. */
	saved: boolean;
}

/** As it was created: never edited, shared, closed, or given a file. Any of those adds a version. */
function isUntouched({ receipt, status, version, visibility }: ExpenseDraft): boolean {
	return version === 1 && status === "open" && visibility === "private" && !receipt;
}

/**
 * Creates the draft once per key. When an earlier attempt did reach the server but its answer was
 * lost, the draft it created is updated with what the person has written since, as long as it is
 * still untouched. A draft that changed meanwhile is returned as it is now and never written over.
 */
export async function createDraft(
	content: ExpenseDraftPatch,
	idempotencyKey: string,
): DraftResult<CreatedDraft> {
	const created: Result<ExpenseDraftResponse, ExpenseDraftApiError> = await apiRequest(
		"/api/expense-drafts",
		{ body: JSON.stringify({ content, idempotencyKey }), method: "POST" },
	);
	if (created.ok) {
		if (!returnedDraft(created.val?.draft))
			return unconfirmed(
				"No pudimos confirmar si se guardó el borrador. Vuelve a guardar desde aquí para comprobarlo.",
			);
		const { draft } = created.val;
		return Ok({ draft, saved: true, untouched: isUntouched(draft) });
	}
	const { code, draft } = created.val;
	if (code !== "IDEMPOTENCY_CONFLICT" || !draft) return Err(created.val);
	if (!isUntouched(draft)) return Ok({ draft, saved: holdsAll(draft, content), untouched: false });

	// The server applies this to version 1 or not at all, so the draft is still only ours after it.
	const updated = await saveDraft(draft.id, content, draft.version);
	if (updated.ok) return Ok({ draft: updated.val.draft, saved: true, untouched: true });
	const latest = updated.val.code === "DRAFT_VERSION_CONFLICT" ? updated.val.draft : undefined;
	if (!latest) return Err(updated.val);
	return Ok({ draft: latest, saved: holdsAll(latest, content), untouched: false });
}

/** Compares the whole draft, so a field that someone else added counts as a difference. */
function holdsAll(draft: ExpenseDraft, content: ExpenseDraftPatch): boolean {
	const sent: ExpenseDraftPatch = { ...EMPTY_DRAFT_CONTENT, ...content };
	return (Object.keys(sent) as Array<keyof ExpenseDraftPatch>).every((field) =>
		field === "itemization"
			? sameItemization(sent.itemization as DraftItemization | null, draft.content.itemization)
			: JSON.stringify(sent[field]) === JSON.stringify(draft.content[field]),
	);
}

/** The server keeps the details of a line that leaves them out, so a line without any says so. */
function withExplicitProducts(content: ExpenseDraftPatch): ExpenseDraftPatch {
	const { itemization } = content;
	if (!itemization) return content;
	const items = itemization.items.map((item) => ({
		...item,
		product: compactProduct(item.product) ?? null,
	}));
	return { ...content, itemization: { ...itemization, items } };
}

export async function saveDraft(
	id: string,
	content: ExpenseDraftPatch,
	version: number,
	editId?: string,
): DraftResult<ExpenseDraftResponse> {
	const result = await apiRequest<ExpenseDraftResponse>(draftUrl(id), {
		body: JSON.stringify({ content: withExplicitProducts(content), editId, version }),
		method: "PATCH",
	});
	if (result.err || nextRevision(result.val, id, version)) return result;
	return unconfirmed(
		"No pudimos confirmar si se guardaron los cambios. Vuelve a guardar desde aquí para comprobarlo.",
	);
}

export async function setDraftVisibility(
	id: string,
	visibility: ExpenseDraftVisibility,
	version: number,
): DraftResult<ExpenseDraftResponse> {
	const result = await apiRequest<ExpenseDraftResponse>(draftUrl(id, "/visibility"), {
		body: JSON.stringify({ version, visibility }),
		method: "PUT",
	});
	if (
		result.err ||
		(nextRevision(result.val, id, version) && result.val.draft.visibility === visibility)
	)
		return result;
	return unconfirmed(
		"No pudimos confirmar quién puede ver el borrador. Revisa si está compartido antes de continuar.",
	);
}

/** Safe to repeat with the same version: a retry returns the expense already created. */
export async function publishDraft(
	id: string,
	version: number,
	acknowledgedDuplicates: AcknowledgedDuplicate[] = [],
): DraftResult<PublishDraftResponse> {
	const result = await apiRequest<PublishDraftResponse>(draftUrl(id, "/publish"), {
		body: JSON.stringify({ acknowledgedDuplicates, version }),
		method: "POST",
	});
	if (result.err || result.val?.expenseId) return result;
	return unconfirmed(
		"No pudimos confirmar la publicación. Revisa este borrador antes de continuar.",
	);
}

export function discardDraft(id: string, version: number): DraftResult<null> {
	return apiRequest(draftUrl(id, `?version=${version}`), { method: "DELETE" });
}

export const DRAFT_RECEIPT_UNCONFIRMED =
	"No pudimos confirmar el cambio. Revisa el comprobante en el borrador guardado antes de cambiarlo o publicar.";

/** Only the reviewed draft's next version can confirm this file change. */
async function checkedReceipt(
	request: DraftResult<ExpenseDraftResponse>,
	id: string,
	version: number,
	upload: boolean,
): DraftResult<ExpenseDraftResponse> {
	const result = await request;
	if (result.err && result.val.httpStatus && result.val.httpStatus < 500) return result;
	if (result.ok && nextRevision(result.val, id, version)) {
		const { receipt } = result.val.draft;
		if (upload ? Boolean(receipt?.filename) : receipt === null) return result;
	}
	return Err({ code: "RECEIPT_UNCONFIRMED", message: DRAFT_RECEIPT_UNCONFIRMED });
}

export function uploadDraftReceipt(
	id: string,
	file: File,
	version: number,
	onProgress?: (percent: number) => void,
): DraftResult<ExpenseDraftResponse> {
	return checkedReceipt(
		sendReceiptFile<ExpenseDraftResponse>(
			"PUT",
			`${draftReceiptUrl(id)}?version=${version}`,
			file,
			onProgress,
		),
		id,
		version,
		true,
	);
}

export function removeDraftReceipt(id: string, version: number): DraftResult<ExpenseDraftResponse> {
	return checkedReceipt(
		apiRequest<ExpenseDraftResponse>(`${draftReceiptUrl(id)}?version=${version}`, {
			method: "DELETE",
		}),
		id,
		version,
		false,
	);
}
