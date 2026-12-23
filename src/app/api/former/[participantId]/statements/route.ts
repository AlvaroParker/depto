import {
	authorizeFormerMember,
	departureNotFoundResponse,
	finalStatementResponse,
	readJsonBody,
} from "@/lib/api/departure-responses";
import { databaseErrorResponse } from "@/lib/api/server";
import { findCurrentDeparture } from "@/lib/db/departures";
import { issueFinalStatement } from "@/lib/db/departure-accounts";
import { StatementIssueSchema } from "@/lib/types/departure";

interface FormerRouteContext {
	params: Promise<{ participantId: string }>;
}

export async function POST(request: Request, { params }: FormerRouteContext): Promise<Response> {
	const authorization = await authorizeFormerMember(request, (await params).participantId);
	if (!authorization.allowed) return authorization.response;
	const body = await readJsonBody(request, StatementIssueSchema);
	if (!body.ok) return body.response;
	const { actor } = authorization;
	const departure = await findCurrentDeparture(actor.householdId, actor.participantId);
	if (departure.err) return databaseErrorResponse();
	if (!departure.val) return departureNotFoundResponse("Indica primero el día en que saliste.");
	return finalStatementResponse(
		await issueFinalStatement(actor, departure.val, body.data.reviewToken),
	);
}
