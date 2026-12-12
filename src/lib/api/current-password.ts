import "server-only";

import { NextResponse } from "next/server";
import type { Result } from "ts-results";
import { databaseErrorResponse } from "@/lib/api/server";
import {
	clearUsernameLoginAttempts,
	isLoginBlocked,
	recordFailedLogin,
} from "@/lib/db/login-attempts";
import type { DbError } from "@/lib/db/safe-db-call";
import { getClientAddress } from "@/lib/util/request";

/**
 * Runs a change that takes the account's current password. Guessing it here counts against the same
 * limit as signing in. Returns a response when the change was refused, or else its outcome.
 */
export async function confirmWithCurrentPassword<T extends string>(
	request: Request,
	username: string,
	change: () => Promise<Result<T | "wrong_password", DbError>>,
): Promise<{ response: Response } | { outcome: Exclude<T, "wrong_password"> }> {
	const attempt = { clientAddress: getClientAddress(request), username };
	const blocked = await isLoginBlocked(attempt);
	if (blocked.err) return { response: databaseErrorResponse() };
	if (blocked.val) {
		return {
			response: NextResponse.json(
				{ message: "Demasiados intentos. Espera unos minutos e inténtalo de nuevo." },
				{ status: 429 },
			),
		};
	}
	const result = await change();
	if (result.err) return { response: databaseErrorResponse() };
	if (result.val === "wrong_password") {
		if ((await recordFailedLogin(attempt)).err) return { response: databaseErrorResponse() };
		const message = "La contraseña actual no es correcta.";
		return {
			response: NextResponse.json(
				{ errors: { currentPassword: [message] }, message },
				{ status: 400 },
			),
		};
	}
	await clearUsernameLoginAttempts(username);
	return { outcome: result.val as Exclude<T, "wrong_password"> };
}
