import { NextResponse } from "next/server";
import type { ZodError } from "zod";
import type { ActorAuthenticationResult } from "@/lib/auth/actor";
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import { AGREED_EXPENSE_MESSAGE } from "@/lib/const/departures";
import { SETTLEMENT_LINKED_MESSAGE } from "@/lib/const/settlements";
import {
	SHARE_CHANGED_CODE,
	SHARE_CHANGED_MESSAGE,
	SHARE_NOT_FOUND_CODE,
} from "@/lib/const/payment-proofs";
import { getOAuthOrigin } from "@/lib/oauth/metadata";
import { serializeOAuthScopes } from "@/lib/oauth/validation";
import type { PossibleDuplicate, PossibleDuplicateApiError } from "@/lib/types/expense-review";

export function unauthorizedResponse() {
	return NextResponse.json({ message: "Debes iniciar sesión." }, { status: 401 });
}

export function settlementLinkedResponse() {
	return NextResponse.json(
		{ code: "SETTLEMENT_LINKED", message: SETTLEMENT_LINKED_MESSAGE },
		{ status: 409, headers: { "Cache-Control": "private, no-store" } },
	);
}

export function forbiddenResponse() {
	return NextResponse.json(
		{ message: "No tienes permisos para realizar esta acción." },
		{ status: 403 },
	);
}

export function bearerUnauthorizedResponse(request: Request) {
	const response = unauthorizedResponse();
	try {
		response.headers.set(
			"WWW-Authenticate",
			`Bearer resource_metadata="${getOAuthOrigin(request)}/.well-known/oauth-protected-resource"`,
		);
	} catch {
		// Configuration failures remain a generic authentication error at this boundary.
	}
	return response;
}

export function actorAuthenticationErrorResponse(
	result: Exclude<ActorAuthenticationResult, { kind: "authenticated" }>,
	request: Request,
) {
	const requestId = crypto.randomUUID();
	console.warn(
		JSON.stringify({ event: "oauth_resource_error", reasonCode: result.kind, requestId }),
	);
	const diagnostic = <T>(response: NextResponse<T>): NextResponse<T> => {
		response.headers.set("X-Request-Id", requestId);
		response.headers.set("Cache-Control", "no-store");
		return response;
	};
	if (result.kind === "storage_error") {
		const response = databaseErrorResponse();
		response.headers.set("Retry-After", "5");
		return diagnostic(response);
	}
	if (result.kind === "household_required") {
		return diagnostic(
			NextResponse.json(
				{
					code: "HOUSEHOLD_REQUIRED",
					households: result.households,
					message: "Elige la casa en la que quieres trabajar.",
				},
				{ status: 409 },
			),
		);
	}
	if (result.kind === "no_household") {
		return diagnostic(
			NextResponse.json(
				{
					code: "NO_HOUSEHOLD",
					message: "Tu cuenta no pertenece a ninguna casa. Crea una o acepta una invitación.",
				},
				{ status: 403 },
			),
		);
	}
	if (result.kind === "forbidden") {
		const response = forbiddenResponse();
		response.headers.set(
			"WWW-Authenticate",
			`Bearer error="insufficient_scope", scope="${serializeOAuthScopes(result.requestedScopes)}"`,
		);
		return diagnostic(response);
	}
	return diagnostic(bearerUnauthorizedResponse(request));
}

export function unsupportedPaymentCurrencyResponse() {
	return NextResponse.json(UNSUPPORTED_PAYMENT_CURRENCY, {
		status: 422,
		headers: { "Cache-Control": "private, no-store" },
	});
}

export function shareNotFoundResponse() {
	return NextResponse.json(
		{ code: SHARE_NOT_FOUND_CODE, message: "No encontramos ese reembolso." },
		{ status: 404 },
	);
}

export function shareChangedResponse() {
	return NextResponse.json(
		{ code: SHARE_CHANGED_CODE, message: SHARE_CHANGED_MESSAGE },
		{ status: 409 },
	);
}

/** The change would rewrite an amount, a day, or a part that people agreed to when someone left. */
export function agreedExpenseResponse() {
	return NextResponse.json(
		{ code: "DEPARTURE_AGREED", message: AGREED_EXPENSE_MESSAGE },
		{ status: 409, headers: { "Cache-Control": "private, no-store" } },
	);
}

export function databaseErrorResponse() {
	return NextResponse.json(
		{ message: "No pudimos acceder a los datos. Inténtalo nuevamente." },
		{ status: 503 },
	);
}

/** Nothing was saved. The client shows the matches and repeats the request with the reviewed IDs. */
export function possibleDuplicateResponse(duplicates: PossibleDuplicate[]) {
	const error: PossibleDuplicateApiError = {
		code: "POSSIBLE_DUPLICATE",
		duplicates,
		message: "Ya hay un gasto parecido. Revísalo antes de guardar este.",
	};
	return NextResponse.json(error, {
		headers: { "cache-control": "private, no-store" },
		status: 409,
	});
}

export function validationErrorResponse(error: ZodError) {
	const errors: Record<string, string[]> = {};
	for (const issue of error.issues) {
		const field = String(issue.path[0] ?? "form");
		(errors[field] ??= []).push(issue.message);
	}
	return NextResponse.json(
		{ code: "VALIDATION_ERROR", errors, message: "Revisa los datos ingresados." },
		{ status: 400 },
	);
}
