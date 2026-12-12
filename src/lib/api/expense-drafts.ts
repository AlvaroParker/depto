import { Err, Ok, type Result } from "ts-results";
import { apiRequest } from "@/lib/api/client";
import { putReceiptFile } from "@/lib/api/receipts";
import {
	EMPTY_DRAFT_CONTENT,
	type ExpenseDraft,
	type ExpenseDraftApiError,
	type ExpenseDraftPatch,
	type ExpenseDraftResponse,
	type ExpenseDraftVisibility,
	type PublishDraftResponse,
} from "@/lib/types/expense-draft";
import type { AcknowledgedDuplicate } from "@/lib/types/expense-review";

type DraftResult<T> = Promise<Result<T, ExpenseDraftApiError>>;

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
	return (Object.keys(sent) as Array<keyof ExpenseDraftPatch>).every(
		(field) => JSON.stringify(sent[field]) === JSON.stringify(draft.content[field]),
	);
}

export function saveDraft(
	id: string,
	content: ExpenseDraftPatch,
	version: number,
	editId?: string,
): DraftResult<ExpenseDraftResponse> {
	return apiRequest(draftUrl(id), {
		body: JSON.stringify({ content, editId, version }),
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
export function publishDraft(
	id: string,
	version: number,
	acknowledgedDuplicates: AcknowledgedDuplicate[] = [],
): DraftResult<PublishDraftResponse> {
	return apiRequest(draftUrl(id, "/publish"), {
		body: JSON.stringify({ acknowledgedDuplicates, version }),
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
