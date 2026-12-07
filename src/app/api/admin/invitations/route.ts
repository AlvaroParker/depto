import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import {
	databaseErrorResponse,
	forbiddenResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { createHouseholdInvitation, listPendingInvitations } from "@/lib/db/households";
import { InvitationInputSchema } from "@/lib/types/household";

export async function GET(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const invitations = await listPendingInvitations(authorization.actor.householdId);
	if (invitations.err) return databaseErrorResponse();
	return NextResponse.json({ invitations: invitations.val });
}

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
