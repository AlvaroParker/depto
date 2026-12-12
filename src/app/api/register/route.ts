import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { accountConflictResponse, rememberHousehold } from "@/lib/api/household-responses";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { isCrossOriginWrite } from "@/lib/auth/actor";
import { registrationAccess } from "@/lib/const/registration";
import { getRegistrationMode } from "@/lib/db/bindings";
import { registerHousehold } from "@/lib/db/household-registration";
import { consumeOAuthRateLimit } from "@/lib/db/oauth";
import { hasAnyAccount } from "@/lib/db/users";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import { HouseholdRegistrationInputSchema } from "@/lib/types/user";
import { getClientAddress } from "@/lib/util/request";

const HOUR_MS = 60 * 60_000;
const RATE_LIMIT = { blockMs: HOUR_MS, limit: 10, windowMs: HOUR_MS };

function refusal(status: number, code: string, message: string) {
	return NextResponse.json({ code, message }, { status });
}

/**
 * Creates an account together with its own household. Setup of an empty installation stays in
 * `/api/bootstrap`, and joining an existing household in `/api/invitations/register`.
 */
export async function POST(request: Request): Promise<Response> {
	if (request.headers.get("authorization") !== null || isCrossOriginWrite(request)) {
		return NextResponse.json({ message: "Solicitud no válida." }, { status: 400 });
	}
	const mode = getRegistrationMode();
	if (registrationAccess(mode, true) === "closed") {
		return refusal(403, "REGISTRATION_CLOSED", "No se pueden crear casas nuevas por ahora.");
	}
	const body: unknown = await request.json().catch(() => null);
	const parsed = HouseholdRegistrationInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const token = parsed.data.token ?? null;
	if (registrationAccess(mode, token !== null) !== "allowed") {
		return refusal(403, "INVITATION_REQUIRED", "Necesitas una invitación para crear una casa.");
	}

	const session = await auth();
	if (session?.storageUnavailable) return databaseErrorResponse();
	if (session?.user) {
		return refusal(
			409,
			"ALREADY_SIGNED_IN",
			`Ya iniciaste sesión como @${session.user.username}. Crea la casa desde Tus casas.`,
		);
	}
	// Counted before hashing a password or looking up any account. The key has its own prefix, so
	// these attempts never share a counter with OAuth client registration.
	const permitted = await consumeOAuthRateLimit(
		"registration",
		await sha256Base64Url(`household:${getClientAddress(request)}`),
		RATE_LIMIT,
	);
	if (permitted.err) return databaseErrorResponse();
	if (!permitted.val) {
		const response = refusal(
			429,
			"TOO_MANY_ATTEMPTS",
			"Hubo demasiados intentos desde tu conexión. El bloqueo dura hasta una hora.",
		);
		response.headers.set("Retry-After", String(RATE_LIMIT.blockMs / 1000));
		return response;
	}
	// The first account must come from setup, which also adopts the data of older installations.
	const configured = await hasAnyAccount();
	if (configured.err) return databaseErrorResponse();
	if (!configured.val) {
		return refusal(409, "SETUP_REQUIRED", "Primero completa la configuración inicial.");
	}

	const created = await registerHousehold(parsed.data, token);
	if (created.err) return databaseErrorResponse();
	if (created.val.kind === "invalid_invitation") {
		// The link may be spent because an earlier attempt worked and its response was lost.
		return refusal(
			410,
			"INVITATION_INVALID",
			"Esta invitación ya no es válida. Si ya creaste tu cuenta, ingresa con ella. Si no, pide un enlace nuevo.",
		);
	}
	if (created.val.kind !== "created") return accountConflictResponse(created.val.kind);
	return rememberHousehold(
		NextResponse.json({ householdId: created.val.householdId }, { status: 201 }),
		created.val.householdId,
	);
}
