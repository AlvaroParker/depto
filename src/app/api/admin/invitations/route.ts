import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import {
	databaseErrorResponse,
	forbiddenResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { createHouseholdInvitation } from "@/lib/db/households";
import { InvitationInputSchema } from "@/lib/types/household";

/** Creates a single-use link to join this household. The token is shown only once. */
export async function POST(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const body: unknown = await request.json().catch(() => ({}));
	const parsed = InvitationInputSchema.safeParse(body ?? {});
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const invitation = await createHouseholdInvitation(
		authorization.actor.householdId,
		authorization.actor.userId,
		parsed.data.role,
	);
	if (invitation.err) return databaseErrorResponse();
	if (!invitation.val) return forbiddenResponse();
	return NextResponse.json(
		{ invitation: invitation.val },
		{ headers: { "Cache-Control": "no-store" }, status: 201 },
	);
}
