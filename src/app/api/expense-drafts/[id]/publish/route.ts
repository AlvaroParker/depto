import { authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	draftFailureResponse,
	draftResponse,
	readDraftRequest,
} from "@/lib/api/expense-draft-responses";
import { publishDraftForActor } from "@/lib/services/expense-drafts";
import { PublishDraftRequestSchema } from "@/lib/types/expense-draft";

/** 201 when this request created the expense, 200 when it had already been created. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readDraftRequest(request, PublishDraftRequestSchema);
	if (body.response) return body.response;
	const result = await publishDraftForActor(
		authorization.actor,
		(await params).id,
		body.data.version,
		undefined,
		body.data.acknowledgedDuplicates,
	);
	// The publish screen only displays the top-level message, without the editor's field errors.
	if (result.kind === "invalid" && result.errors.initialPaidParticipantIds?.[0])
		return draftResponse(
			{
				code: "VALIDATION_ERROR",
				errors: result.errors,
				message: result.errors.initialPaidParticipantIds[0],
			},
			400,
		);
	if (result.kind !== "published") return draftFailureResponse(result);
	const { expense, expenseId, replayed } = result;
	return draftResponse({ expense, expenseId, replayed }, replayed ? 200 : 201);
}
