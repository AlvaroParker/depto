import { NextResponse } from "next/server";
import { z } from "zod";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { sendEmailVerification } from "@/lib/services/account-email";
import { emailSchema } from "@/lib/types/user";

const FAILURES = {
	ineligible: {
		message: "Tu correo cambió o ya está verificado. Revisa la dirección guardada.",
		status: 409,
	},
	limited: {
		message: "Alcanzaste el límite de solicitudes. Espera hasta una hora para pedir otro enlace.",
		status: 429,
	},
	mail_failed: {
		message: "No pudimos enviar el correo. Inténtalo de nuevo en unos minutos.",
		status: 502,
	},
	mail_unavailable: {
		message: "Esta instalación no puede enviar correos por ahora.",
		status: 503,
	},
} as const;

export async function POST(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind === "storage_error") return databaseErrorResponse();
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const parsed = z
		.object({ email: emailSchema.optional() })
		.safeParse(request.body ? await request.json().catch(() => null) : {});
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const outcome = await sendEmailVerification(authenticated.account.id, parsed.data.email);
	if (outcome === "sent") return new Response(null, { status: 204 });
	if (outcome === "storage_error") return databaseErrorResponse();
	const { message, status } = FAILURES[outcome];
	return NextResponse.json({ message }, { status });
}
