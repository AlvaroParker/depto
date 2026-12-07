import "server-only";

import { authenticateRequestActor } from "@/lib/auth/actor";
import { actorAuthenticationErrorResponse, forbiddenResponse } from "@/lib/api/server";
import { canManageHousehold } from "@/lib/const/roles";
import type { AuthenticatedActor } from "@/lib/types/actor";

export type HouseholdAuthorization =
	{ actor: AuthenticatedActor; allowed: true } | { allowed: false; response: Response };

/** Browser sessions acting in their selected household, with any role. */
export async function authorizeHouseholdMember(request: Request): Promise<HouseholdAuthorization> {
	const authenticated = await authenticateRequestActor(request, { allowBearer: false });
	if (authenticated.kind !== "authenticated") {
		return { allowed: false, response: actorAuthenticationErrorResponse(authenticated, request) };
	}
	return { actor: authenticated.actor, allowed: true };
}

/** Roster, invitations, roles, categories, and settings: admins of the selected household only. */
export async function authorizeHouseholdAdmin(request: Request): Promise<HouseholdAuthorization> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization;
	if (!canManageHousehold(authorization.actor.householdRole)) {
		return { allowed: false, response: forbiddenResponse() };
	}
	return authorization;
}
