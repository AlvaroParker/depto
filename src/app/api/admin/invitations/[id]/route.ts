import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { databaseErrorResponse } from "@/lib/api/server";
import { revokeHouseholdInvitation } from "@/lib/db/households";

export async function DELETE(
	request: Request,
	{ params }: { params: Promise<{ id: string }> },
): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const revoked = await revokeHouseholdInvitation(
		authorization.actor.householdId,
		authorization.actor.userId,
		(await params).id,
	);
	if (revoked.err) return databaseErrorResponse();
	if (!revoked.val) {
		return NextResponse.json({ message: "No encontramos esa invitación." }, { status: 404 });
	}
	return new Response(null, { status: 204 });
}
