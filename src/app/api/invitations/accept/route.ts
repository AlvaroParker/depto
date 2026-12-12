import { NextResponse } from "next/server";
import { rememberHousehold } from "@/lib/api/household-responses";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { acceptInvitation } from "@/lib/db/households";
import { InvitationAcceptSchema } from "@/lib/types/household";

export async function POST(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind === "storage_error") return databaseErrorResponse();
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = InvitationAcceptSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	if (parsed.data.accountId !== authenticated.account.id) {
		return NextResponse.json(
			{ message: "Iniciaste sesión con otra cuenta. Recarga la página antes de unirte." },
			{ status: 409 },
		);
	}
	const result = await acceptInvitation(parsed.data.token, authenticated.account);
	if (result.err) return databaseErrorResponse();
	// Current members keep their role; the link stays unused for whoever it was meant for.
	if (result.val.kind !== "joined" && result.val.kind !== "already_member") {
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
