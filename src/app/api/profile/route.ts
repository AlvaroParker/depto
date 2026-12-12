import { NextResponse } from "next/server";
import { accountConflictResponse } from "@/lib/api/household-responses";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { updateOwnProfile } from "@/lib/db/users";
import { ProfileInputSchema } from "@/lib/types/user";

export async function PATCH(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind === "storage_error") return databaseErrorResponse();
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = ProfileInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await updateOwnProfile(authenticated.account.id, parsed.data);
	if (result.err) return databaseErrorResponse();
	if (result.val === "not_found") return unauthorizedResponse();
	if (result.val === "email_locked") {
		const message = "Cambia tu correo en la sección Correo de Ajustes. Recarga la página.";
		return NextResponse.json({ errors: { email: [message] }, message }, { status: 409 });
	}
	if (result.val === "username_taken") return accountConflictResponse("username_taken");
	return new Response(null, { status: 204 });
}
