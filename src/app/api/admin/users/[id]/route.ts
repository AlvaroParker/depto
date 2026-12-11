import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { lastAdminResponse, memberNotFoundResponse } from "@/lib/api/household-responses";
import { databaseErrorResponse } from "@/lib/api/server";
import { removeHouseholdMember } from "@/lib/db/households";

interface UserRouteContext {
	params: Promise<{ id: string }>;
}

/**
 * Removes the member from this household only. Their history stays, their other households are
 * unaffected, and connections bound to this household stop working.
 */
export async function DELETE(request: Request, { params }: UserRouteContext): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;

	const result = await removeHouseholdMember(
		authorization.actor.householdId,
		authorization.actor.userId,
		(await params).id,
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "not_found") return memberNotFoundResponse();
	if (result.val.kind === "last_admin") return lastAdminResponse();
	return new Response(null, { status: 204 });
}
