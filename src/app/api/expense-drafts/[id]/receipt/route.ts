import { authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	draftFailureResponse,
	draftNotFoundResponse,
	draftResponse,
	readDraftVersion,
} from "@/lib/api/expense-draft-responses";
import { readReceiptUpload, receiptFileResponse } from "@/lib/api/receipt-upload";
import { databaseErrorResponse } from "@/lib/api/server";
import { findExpenseDraft } from "@/lib/db/expense-drafts";
import { attachDraftReceipt, removeDraftReceipt } from "@/lib/services/expense-drafts";

interface DraftRouteContext {
	params: Promise<{ id: string }>;
}

export async function GET(request: Request, { params }: DraftRouteContext) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const found = await findExpenseDraft(authorization.actor, (await params).id);
	if (found.err) return databaseErrorResponse();
	if (!found.val) return draftNotFoundResponse();
	return receiptFileResponse(found.val.receipt);
}

export async function PUT(request: Request, { params }: DraftRouteContext) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const reviewed = readDraftVersion(request);
	if (reviewed.response) return reviewed.response;
	const upload = await readReceiptUpload(request);
	if (upload.response) return upload.response;
	const result = await attachDraftReceipt(
		authorization.actor,
		(await params).id,
		reviewed.version,
		upload.file,
	);
	if (result.kind !== "updated") return draftFailureResponse(result);
	return draftResponse({ draft: result.draft });
}

export async function DELETE(request: Request, { params }: DraftRouteContext) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const reviewed = readDraftVersion(request);
	if (reviewed.response) return reviewed.response;
	const result = await removeDraftReceipt(authorization.actor, (await params).id, reviewed.version);
	if (result.kind !== "updated") return draftFailureResponse(result);
	return draftResponse({ draft: result.draft });
}
