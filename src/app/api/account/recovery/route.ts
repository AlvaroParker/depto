import { after, NextResponse } from "next/server";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { RECOVERY_ADDRESS_LIMIT, RECOVERY_IDENTIFIER_LIMIT } from "@/lib/const/auth";
import { consumeAccountRateLimit } from "@/lib/db/account-rate-limits";
import { getBindings } from "@/lib/db/bindings";
import { getAccountMailConfig } from "@/lib/email/account-links";
import { sendPasswordRecovery } from "@/lib/services/account-email";
import { PasswordRecoveryInputSchema } from "@/lib/types/user";
import { getClientAddress } from "@/lib/util/request";

/**
 * Every answer depends only on the request and the installation, never on whether the account
 * exists. The lookup and the email happen after the response, so its timing says nothing either.
 */
export async function POST(request: Request): Promise<Response> {
	const body: unknown = await request.json().catch(() => null);
	const parsed = PasswordRecoveryInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const bindings = getBindings();
	const config = getAccountMailConfig(bindings);
	if (!config) {
		return NextResponse.json(
			{
				code: "MAIL_UNAVAILABLE",
				message: "Esta instalación no puede enviar correos por ahora. No enviamos ningún enlace.",
			},
			{ status: 503 },
		);
	}
	const identifier = parsed.data.identifier.toLowerCase();
	for (const [operation, key, limit] of [
		["recovery_address", getClientAddress(request), RECOVERY_ADDRESS_LIMIT],
		["recovery_identifier", identifier, RECOVERY_IDENTIFIER_LIMIT],
	] as const) {
		const allowed = await consumeAccountRateLimit(operation, key, limit, bindings.DB);
		if (allowed.err) return databaseErrorResponse();
		if (!allowed.val) {
			return NextResponse.json(
				{ message: "Demasiadas solicitudes. Espera una hora e inténtalo de nuevo." },
				{ status: 429 },
			);
		}
	}
	after(() => sendPasswordRecovery(identifier, { config, database: bindings.DB }));
	return new Response(null, { status: 202 });
}
