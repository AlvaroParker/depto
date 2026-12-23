import "server-only";

import { NextResponse } from "next/server";
import type { Result } from "ts-results";
import type { z } from "zod";
import {
	databaseErrorResponse,
	forbiddenResponse,
	unauthorizedResponse,
	unsupportedPaymentCurrencyResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { agreementResponse } from "@/lib/api/agreement-responses";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import type { issueFinalStatement } from "@/lib/db/departure-accounts";
import type { ChargeChange } from "@/lib/db/departure-charges";
import { type DepartureChange, findFormerActor } from "@/lib/db/departures";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import type { DbError } from "@/lib/db/safe-db-call";
import type { AgreementResult } from "@/lib/db/settlement-actions";
import type { TransferChange } from "@/lib/db/transfers";
import type { TransferRecordOutcome, TransferServiceError } from "@/lib/services/transfers";
import type { FormerActor } from "@/lib/types/actor";

export function departureNotFoundResponse(message = "No encontramos esa salida.") {
	return NextResponse.json({ message }, { status: 404 });
}

export function departureChangedResponse(
	message = "Algo cambió mientras lo revisabas. Actualizamos los datos: revísalos y vuelve a confirmar.",
) {
	return NextResponse.json({ code: "DEPARTURE_CHANGED", message }, { status: 409 });
}

export function requestKeyConflictResponse() {
	return NextResponse.json(
		{
			code: "REQUEST_CONFLICT",
			message: "Esa solicitud ya se usó con otros datos. Revisa el resultado antes de repetirla.",
		},
		{ status: 409 },
	);
}

/** Access can start or end between the check and the write, which then writes nothing. */
export function departureErrorResponse({ cause }: DbError) {
	return isExpenseActorForbidden(cause) ? forbiddenResponse() : databaseErrorResponse();
}

/**
 * Resolves someone acting for themselves after losing access to a household. Only a web session
 * gets here: requests with an Authorization header, connected apps included, are refused. Another
 * person's id, or one whose access is active again, reads exactly like a missing one.
 */
export async function authorizeFormerMember(
	request: Request,
	participantId: string,
): Promise<{ actor: FormerActor; allowed: true } | { allowed: false; response: Response }> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind !== "authenticated")
		return { allowed: false, response: unauthorizedResponse() };
	const actor = await findFormerActor(authenticated.account.id, participantId);
	if (actor.err) return { allowed: false, response: databaseErrorResponse() };
	if (!actor.val)
		return {
			allowed: false,
			response: departureNotFoundResponse(
				"No encontramos una casa de la que hayas salido. Si volviste, entra a ella para continuar.",
			),
		};
	return { actor: actor.val, allowed: true };
}

export async function readJsonBody<Schema extends z.ZodType>(
	request: Request,
	schema: Schema,
): Promise<{ data: z.infer<Schema>; ok: true } | { ok: false; response: Response }> {
	const parsed = schema.safeParse(await request.json().catch(() => null));
	return parsed.success
		? { data: parsed.data, ok: true }
		: { ok: false, response: validationErrorResponse(parsed.error) };
}

export function departureChangeResponse(result: Result<DepartureChange, DbError>): Response {
	if (result.err) return departureErrorResponse(result.val);
	switch (result.val.kind) {
		case "done":
			return NextResponse.json({ departure: result.val.departure });
		case "changed":
			return departureChangedResponse();
		case "not_found":
			return departureNotFoundResponse();
		case "invalid_date":
			return NextResponse.json(
				{
					code: "VALIDATION_ERROR",
					errors: {
						departureOn: ["Revisa el año. Puede ser un día pasado o hasta un año más."],
					},
					message: "Revisa la fecha de salida.",
				},
				{ status: 400 },
			);
	}
}

export function chargeChangeResponse(result: Result<ChargeChange, DbError>): Response {
	if (result.err) return departureErrorResponse(result.val);
	switch (result.val.kind) {
		case "done":
			return NextResponse.json({ chargeId: result.val.chargeId, replayed: result.val.replayed });
		case "changed":
			return departureChangedResponse();
		case "conflict":
			return requestKeyConflictResponse();
		case "not_found":
			return departureNotFoundResponse("No encontramos esa propuesta.");
		case "invalid":
			return NextResponse.json(
				{ code: "VALIDATION_ERROR", message: result.val.message },
				{ status: 400 },
			);
	}
}

export function finalStatementResponse(
	result: Awaited<ReturnType<typeof issueFinalStatement>>,
): Response {
	if (result.err) return departureErrorResponse(result.val);
	if (result.val.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	return result.val.kind === "issued"
		? NextResponse.json({ id: result.val.statement.id, number: result.val.statement.number })
		: departureChangedResponse(
				"Algún saldo cambió mientras lo revisabas. Revisa el estado actualizado antes de guardarlo.",
			);
}

export function formerTransferErrorResponse(error: TransferServiceError): Response {
	switch (error.kind) {
		case "database_error":
			return databaseErrorResponse();
		case "forbidden":
			return forbiddenResponse();
		case "invalid_proof":
			return NextResponse.json(
				{ code: "INVALID_PROOF", message: error.message },
				{ status: error.message.includes("10 MB") ? 413 : 400 },
			);
		case "storage_error":
			return NextResponse.json(
				{
					code: "TRANSFER_PROOF_NOT_SAVED",
					message: "No pudimos guardar el comprobante. Inténtalo nuevamente.",
				},
				{ status: 503 },
			);
	}
}

export function formerRedirectReviewResponse() {
	return NextResponse.json(
		{
			code: "REDIRECT_REVIEW_REQUIRED",
			message:
				"Antes de registrar otro pago, revisa la transferencia pendiente en Acuerdos entre varias personas.",
		},
		{ status: 409, headers: { "Cache-Control": "private, no-store" } },
	);
}

export function recordedTransferResponse(outcome: TransferRecordOutcome): Response {
	if (outcome.kind === "redirect_review_required") return formerRedirectReviewResponse();
	if (outcome.kind === "changed" || outcome.kind === "not_found" || outcome.kind === "self_target")
		return departureChangedResponse(
			"Los datos del pago cambiaron. Revisa el saldo y las transferencias registradas antes de volver a confirmar.",
		);
	if (outcome.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	if (outcome.kind === "conflict") return requestKeyConflictResponse();
	return NextResponse.json({ id: outcome.payment.id, replayed: outcome.replayed });
}

/** Asking to undo an agreement, or answering, after leaving. The answer carries none of its terms. */
export function formerAgreementResponse(result: AgreementResult): Response {
	if (result.err) return departureErrorResponse(result.val);
	return result.val.kind === "changed" ? departureChangedResponse() : agreementResponse(result);
}

export function transferChangeResponse(outcome: TransferChange): Response {
	switch (outcome.kind) {
		case "done":
			return NextResponse.json({ id: outcome.transfer.id, replayed: outcome.replayed });
		case "changed":
			return departureChangedResponse();
		case "held":
			return departureChangedResponse(
				"Un gasto eliminado retiene parte de este dinero. Pide a alguien de la casa que lo restaure.",
			);
		case "unsupported_currency":
			return unsupportedPaymentCurrencyResponse();
		case "not_found":
			return departureNotFoundResponse("No encontramos esa transferencia.");
	}
}
