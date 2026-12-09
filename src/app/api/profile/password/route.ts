import { NextResponse } from "next/server";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import {
	clearUsernameLoginAttempts,
	isLoginBlocked,
	recordFailedLogin,
} from "@/lib/db/login-attempts";
import { changeOwnPassword } from "@/lib/db/users";
import { PasswordChangeInputSchema } from "@/lib/types/user";
import { getClientAddress } from "@/lib/util/request";

export async function PUT(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = PasswordChangeInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	// Guessing the current password counts against the same limit as signing in.
	const attempt = {
		clientAddress: getClientAddress(request),
		username: authenticated.account.username,
	};
	const blocked = await isLoginBlocked(attempt);
	if (blocked.err) return databaseErrorResponse();
	if (blocked.val) {
		return NextResponse.json(
			{ message: "Demasiados intentos. Espera unos minutos e inténtalo de nuevo." },
			{ status: 429 },
		);
	}
	const result = await changeOwnPassword(authenticated.account.id, parsed.data);
	if (result.err) return databaseErrorResponse();
	if (result.val === "wrong_password") {
		if ((await recordFailedLogin(attempt)).err) return databaseErrorResponse();
		const message = "La contraseña actual no es correcta.";
		return NextResponse.json({ errors: { currentPassword: [message] }, message }, { status: 400 });
	}
	await clearUsernameLoginAttempts(attempt.username);
	return new Response(null, { status: 204 });
}
