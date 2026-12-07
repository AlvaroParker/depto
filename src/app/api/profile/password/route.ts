import { NextResponse } from "next/server";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { changeOwnPassword } from "@/lib/db/users";
import { PasswordChangeInputSchema } from "@/lib/types/user";

export async function PUT(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = PasswordChangeInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await changeOwnPassword(authenticated.account.id, parsed.data);
	if (result.err) return databaseErrorResponse();
	if (result.val === "wrong_password") {
		const message = "La contraseña actual no es correcta.";
		return NextResponse.json({ errors: { currentPassword: [message] }, message }, { status: 400 });
	}
	return new Response(null, { status: 204 });
}
