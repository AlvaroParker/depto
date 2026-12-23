import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import {
	actorAuthenticationErrorResponse,
	databaseErrorResponse,
	forbiddenResponse,
	settlementLinkedResponse,
	unsupportedPaymentCurrencyResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { updateOpenShareAmount } from "@/lib/db/expense-shares";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import { SHARE_AMOUNT_LOCKED_MESSAGE } from "@/lib/const/payment-proofs";
import { OpenShareAmountInputSchema, type OpenShareAmountResponse } from "@/lib/types/expense";

interface AmountRouteContext {
	params: Promise<{ id: string }>;
}

export async function PATCH(
	request: Request,
	{ params }: AmountRouteContext,
): Promise<NextResponse> {
	const authenticated = await authenticateRequestActor(request, {
		requiredScope: "reimbursements:write",
	});
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json(
			{ message: "El cuerpo de la solicitud no es válido." },
			{ status: 400 },
		);
	}
	const parsed = OpenShareAmountInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await updateOpenShareAmount(
		authenticated.actor.householdId,
		(await params).id,
		parsed.data.shareAmountMinor,
		{ id: authenticated.actor.userId, participantId: authenticated.actor.participantId },
	);
	if (result.err)
		return isExpenseActorForbidden(result.val.cause)
			? forbiddenResponse()
			: databaseErrorResponse();
	if (result.val.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	if (result.val.kind === "not_found") {
		return NextResponse.json({ message: "No encontramos ese reembolso." }, { status: 404 });
	}
	if (result.val.kind === "forbidden") return forbiddenResponse();
	if (result.val.kind === "not_open") {
		return NextResponse.json(
			{ message: "Solo las cuentas abiertas permiten cambiar montos individuales." },
			{ status: 409 },
		);
	}
	if (result.val.kind === "payer_immutable") {
		return NextResponse.json(
			{ message: "La parte de quien pagó se calcula automáticamente." },
			{ status: 400 },
		);
	}
	if (result.val.kind === "settlement_linked") return settlementLinkedResponse();
	if (result.val.kind === "paid_locked") {
		return NextResponse.json({ message: SHARE_AMOUNT_LOCKED_MESSAGE }, { status: 409 });
	}
	if (result.val.kind === "amount_exceeds_total") {
		return NextResponse.json(
			{ message: "El monto supera el saldo disponible de la cuenta." },
			{ status: 409 },
		);
	}
	return NextResponse.json<OpenShareAmountResponse>({ shares: result.val.shares });
}
