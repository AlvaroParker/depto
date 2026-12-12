import { NextResponse } from "next/server";
import { databaseErrorResponse, unauthorizedResponse } from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { sendEmailVerification } from "@/lib/services/account-email";

const FAILURES = {
	ineligible: {
		message: "No hay un correo pendiente de verificar. Recarga la página.",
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
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const outcome = await sendEmailVerification(authenticated.account.id);
	if (outcome === "sent") return new Response(null, { status: 204 });
	if (outcome === "storage_error") return databaseErrorResponse();
	const { message, status } = FAILURES[outcome];
	return NextResponse.json({ message }, { status });
}
