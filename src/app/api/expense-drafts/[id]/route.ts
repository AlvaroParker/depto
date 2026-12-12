import { authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	draftFailureResponse,
	draftNotFoundResponse,
	draftResponse,
	readDraftRequest,
	readDraftVersion,
} from "@/lib/api/expense-draft-responses";
import { databaseErrorResponse } from "@/lib/api/server";
import { findExpenseDraft } from "@/lib/db/expense-drafts";
import {
	discardDraftForActor,
	reviewExpenseDraft,
	saveDraftForActor,
} from "@/lib/services/expense-drafts";
import { SaveDraftRequestSchema } from "@/lib/types/expense-draft";

interface DraftRouteContext {
	params: Promise<{ id: string }>;
}

export async function GET(request: Request, { params }: DraftRouteContext) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const { actor } = authorization;
	const found = await findExpenseDraft(actor, (await params).id);
	if (found.err) return databaseErrorResponse();
	if (!found.val) return draftNotFoundResponse();
	const { draft } = found.val;
	// A closed draft has nothing left to review. Its status and expense ID say what became of it.
	if (draft.status !== "open") return draftResponse({ draft });
	const review = await reviewExpenseDraft(draft, actor.householdId);
	if ("kind" in review) return databaseErrorResponse();
	return draftResponse({ draft, review });
}

export async function PATCH(request: Request, { params }: DraftRouteContext) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readDraftRequest(request, SaveDraftRequestSchema);
	if (body.response) return body.response;
	const { content, editId, version } = body.data;
	const result = await saveDraftForActor(authorization.actor, (await params).id, content, version, {
		editId,
	});
	if (result.kind !== "updated") return draftFailureResponse(result);
	return draftResponse({ draft: result.draft });
}

export async function DELETE(request: Request, { params }: DraftRouteContext) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const reviewed = readDraftVersion(request);
	if (reviewed.response) return reviewed.response;
	const result = await discardDraftForActor(
		authorization.actor,
		(await params).id,
		reviewed.version,
	);
	if (result.kind !== "discarded") return draftFailureResponse(result);
	return new Response(null, { status: 204 });
}
