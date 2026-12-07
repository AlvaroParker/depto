import { NextResponse } from "next/server";
import { rememberHousehold } from "@/lib/api/household-responses";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { acceptInvitation } from "@/lib/db/households";
import { InvitationTokenSchema } from "@/lib/types/household";

/** Lets the signed-in account join the invitation's household with the invited role. */
export async function POST(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = InvitationTokenSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await acceptInvitation(parsed.data.token, authenticated.account);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind !== "joined") {
		return NextResponse.json(
			{ message: "Esta invitación ya no es válida. Pide una nueva a quien administra la casa." },
			{ status: 410 },
		);
	}
	return rememberHousehold(
		NextResponse.json({ household: result.val.membership }),
		result.val.membership.householdId,
	);
}
