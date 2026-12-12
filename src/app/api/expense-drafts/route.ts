import { authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	draftFailureResponse,
	draftResponse,
	readDraftRequest,
} from "@/lib/api/expense-draft-responses";
import { databaseErrorResponse } from "@/lib/api/server";
import { listExpenseDrafts } from "@/lib/db/expense-drafts";
import { createDraftForActor } from "@/lib/services/expense-drafts";
import { CreateDraftRequestSchema } from "@/lib/types/expense-draft";

export async function GET(request: Request) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const drafts = await listExpenseDrafts(authorization.actor);
	if (drafts.err) return databaseErrorResponse();
	return draftResponse({ drafts: drafts.val });
}

export async function POST(request: Request) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readDraftRequest(request, CreateDraftRequestSchema);
	if (body.response) return body.response;
	const { content, idempotencyKey } = body.data;
	const result = await createDraftForActor(authorization.actor, content, idempotencyKey);
	if (result.kind === "created") return draftResponse({ draft: result.draft }, 201);
	if (result.kind === "replayed") return draftResponse({ draft: result.draft });
	if (result.kind === "conflict") {
		return draftResponse(
			{
				code: "IDEMPOTENCY_CONFLICT",
				draft: result.draft,
				message: "Esta clave ya creó un borrador con otros datos.",
			},
			409,
		);
	}
	return draftFailureResponse(result);
}
