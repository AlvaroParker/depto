import { authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	departureNotFoundResponse,
	finalStatementResponse,
	readJsonBody,
} from "@/lib/api/departure-responses";
import { databaseErrorResponse, forbiddenResponse } from "@/lib/api/server";
import { canManageHousehold } from "@/lib/const/roles";
import { findDeparture } from "@/lib/db/departures";
import { issueFinalStatement } from "@/lib/db/departure-accounts";
import { StatementIssueSchema } from "@/lib/types/departure";

interface DepartureRouteContext {
	params: Promise<{ id: string }>;
}

/** Issues the final statement exactly as reviewed, for the person who leaves or an admin. */
export async function POST(request: Request, { params }: DepartureRouteContext): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readJsonBody(request, StatementIssueSchema);
	if (!body.ok) return body.response;
	const { actor } = authorization;
	const departure = await findDeparture(actor.householdId, (await params).id);
	if (departure.err) return databaseErrorResponse();
	if (!departure.val) return departureNotFoundResponse();
	if (
		departure.val.participantId !== actor.participantId &&
		!canManageHousehold(actor.householdRole)
	)
		return forbiddenResponse();
	return finalStatementResponse(
		await issueFinalStatement(actor, departure.val, body.data.reviewToken),
	);
}
