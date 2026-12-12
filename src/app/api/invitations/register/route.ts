import { NextResponse } from "next/server";
import { accountConflictResponse, rememberHousehold } from "@/lib/api/household-responses";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { registerWithInvitation } from "@/lib/db/households";
import { InvitationRegistrationInputSchema } from "@/lib/types/user";

export async function POST(request: Request): Promise<Response> {
	if (request.headers.get("authorization") !== null) {
		return NextResponse.json({ message: "Solicitud no válida." }, { status: 400 });
	}
	const body: unknown = await request.json().catch(() => null);
	const parsed = InvitationRegistrationInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await registerWithInvitation(parsed.data.token, parsed.data);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "invalid" || result.val.kind === "already_member") {
		return NextResponse.json(
			{
				code: "INVITATION_INVALID",
				message:
					"Esta invitación ya no es válida. Si ya creaste tu cuenta, ingresa con ella. Si no, pide otro enlace a quien administra la casa.",
			},
			{ status: 410 },
		);
	}
	if (result.val.kind !== "joined") return accountConflictResponse(result.val.kind);
	return rememberHousehold(
		NextResponse.json({ household: result.val.membership }, { status: 201 }),
		result.val.membership.householdId,
	);
}
