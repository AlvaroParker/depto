import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import {
	actorAuthenticationErrorResponse,
	databaseErrorResponse,
	forbiddenResponse,
	shareChangedResponse,
	shareNotFoundResponse,
	settlementLinkedResponse,
	unsupportedPaymentCurrencyResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { redirectReviewResponse } from "@/lib/api/transfer-responses";
import { updateShareStatus } from "@/lib/db/expense-shares";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import { PAYMENT_CHANGED, PAYMENT_REVIEW_HEADER } from "@/lib/const/payment-proofs";
import { ShareStatusInputSchema } from "@/lib/types/expense";

interface ShareRouteContext {
	params: Promise<{ id: string }>;
}

export async function PATCH(request: Request, { params }: ShareRouteContext) {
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
	const parsed = ShareStatusInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await updateShareStatus(
		authenticated.actor.householdId,
		(await params).id,
		parsed.data.status,
		{
			id: authenticated.actor.userId,
			participantId: authenticated.actor.participantId,
		},
		undefined,
		undefined,
		parsed.data.expectedRemainingMinor,
		request.headers.get(PAYMENT_REVIEW_HEADER) ?? undefined,
	);
	if (result.err)
		return isExpenseActorForbidden(result.val.cause)
			? forbiddenResponse()
			: databaseErrorResponse();
	if (result.val.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	if (result.val.kind === "redirect_review_required") return redirectReviewResponse();
	if (result.val.kind === "settlement_linked") return settlementLinkedResponse();
	if (result.val.kind === "not_found") return shareNotFoundResponse();
	if (result.val.kind === "payer_immutable")
		return NextResponse.json(
			{ message: "La parte de quien pagó no se puede cambiar." },
			{ status: 400 },
		);
	if (result.val.kind === "zero_amount")
		return NextResponse.json(
			{ message: "Un monto de $0 no necesita marcarse como pagado." },
			{ status: 400 },
		);
	if (result.val.kind === "forbidden") return forbiddenResponse();
	if (result.val.kind === "changed")
		return parsed.data.status === "pending"
			? NextResponse.json(PAYMENT_CHANGED, { status: 409 })
			: shareChangedResponse();
	return NextResponse.json(result.val.share);
}
