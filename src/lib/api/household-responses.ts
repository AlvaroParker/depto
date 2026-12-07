import "server-only";

import { NextResponse } from "next/server";
import { getSecureCookieOverride } from "@/lib/auth/cookies";
import { HOUSEHOLD_COOKIE, householdCookieOptions } from "@/lib/auth/household";
import type { AccountConflict } from "@/lib/db/users";

/** Remembers the browser's working household. Access is still checked on every request. */
export function rememberHousehold<T>(response: NextResponse<T>, householdId: string) {
	const secure =
		getSecureCookieOverride({
			nextjsEnv: process.env.NEXTJS_ENV,
			nodeEnv: process.env.NODE_ENV,
		}) !== false;
	response.cookies.set(HOUSEHOLD_COOKIE, householdId, householdCookieOptions(secure));
	return response;
}

export function accountConflictResponse(conflict: AccountConflict) {
	return conflict === "username_taken"
		? NextResponse.json(
				{
					errors: { username: ["Ese nombre de usuario ya está ocupado."] },
					message: "Ese nombre de usuario ya está ocupado.",
				},
				{ status: 409 },
			)
		: NextResponse.json(
				{
					errors: { email: ["Ese correo ya está ocupado."] },
					message: "Ese correo ya está ocupado.",
				},
				{ status: 409 },
			);
}

export function lastAdminResponse() {
	return NextResponse.json(
		{
			code: "LAST_ADMIN",
			message:
				"La casa necesita al menos una persona administradora. Asigna ese rol a alguien más antes de continuar.",
		},
		{ status: 409 },
	);
}

export function memberNotFoundResponse() {
	return NextResponse.json(
		{ message: "No encontramos a esa persona en la casa." },
		{ status: 404 },
	);
}
