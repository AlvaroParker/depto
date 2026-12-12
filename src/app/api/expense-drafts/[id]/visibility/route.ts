import { authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	draftFailureResponse,
	draftResponse,
	readDraftRequest,
} from "@/lib/api/expense-draft-responses";
import { databaseErrorResponse } from "@/lib/api/server";
import { setExpenseDraftVisibility } from "@/lib/db/expense-drafts";
import { ShareDraftRequestSchema } from "@/lib/types/expense-draft";

/** Only the creator can share a draft with the household or make it private again. */
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readDraftRequest(request, ShareDraftRequestSchema);
	if (body.response) return body.response;
	const result = await setExpenseDraftVisibility(
		authorization.actor,
		(await params).id,
		body.data.visibility,
		body.data.version,
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind !== "updated") return draftFailureResponse(result.val);
	return draftResponse({ draft: result.val.draft });
}
