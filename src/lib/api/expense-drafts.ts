import type { Result } from "ts-results";
import { apiRequest } from "@/lib/api/client";
import { putReceiptFile } from "@/lib/api/receipts";
import type {
	ExpenseDraftApiError,
	ExpenseDraftPatch,
	ExpenseDraftResponse,
	ExpenseDraftVisibility,
	PublishDraftResponse,
} from "@/lib/types/expense-draft";

type DraftResult<T> = Promise<Result<T, ExpenseDraftApiError>>;

function draftUrl(id: string, action = ""): string {
	return `/api/expense-drafts/${encodeURIComponent(id)}${action}`;
}

export function draftReceiptUrl(id: string): string {
	return draftUrl(id, "/receipt");
}

/**
 * Creates the draft once per key. When an earlier attempt did reach the server but its answer was
 * lost, the draft it created is updated with what the person has written since.
 */
export async function createDraft(
	content: ExpenseDraftPatch,
	idempotencyKey: string,
): DraftResult<ExpenseDraftResponse> {
	const created: Result<ExpenseDraftResponse, ExpenseDraftApiError> = await apiRequest(
		"/api/expense-drafts",
		{ body: JSON.stringify({ content, idempotencyKey }), method: "POST" },
	);
	if (created.ok || created.val.code !== "IDEMPOTENCY_CONFLICT" || !created.val.draft)
		return created;
	return saveDraft(created.val.draft.id, content, 1);
}

export function saveDraft(
	id: string,
	content: ExpenseDraftPatch,
	version: number,
): DraftResult<ExpenseDraftResponse> {
	return apiRequest(draftUrl(id), {
		body: JSON.stringify({ content, version }),
		method: "PATCH",
	});
}

export function setDraftVisibility(
	id: string,
	visibility: ExpenseDraftVisibility,
	version: number,
): DraftResult<ExpenseDraftResponse> {
	return apiRequest(draftUrl(id, "/visibility"), {
		body: JSON.stringify({ version, visibility }),
		method: "PUT",
	});
}

/** Safe to repeat with the same version: a retry returns the expense already created. */
export function publishDraft(id: string, version: number): DraftResult<PublishDraftResponse> {
	return apiRequest(draftUrl(id, "/publish"), {
		body: JSON.stringify({ version }),
		method: "POST",
	});
}

export function discardDraft(id: string, version: number): DraftResult<null> {
	return apiRequest(draftUrl(id, `?version=${version}`), { method: "DELETE" });
}

export function uploadDraftReceipt(
	id: string,
	file: File,
	version: number,
	onProgress?: (percent: number) => void,
): DraftResult<ExpenseDraftResponse> {
	return putReceiptFile(`${draftReceiptUrl(id)}?version=${version}`, file, onProgress);
}

export function removeDraftReceipt(id: string, version: number): DraftResult<ExpenseDraftResponse> {
	return apiRequest(`${draftReceiptUrl(id)}?version=${version}`, { method: "DELETE" });
}
