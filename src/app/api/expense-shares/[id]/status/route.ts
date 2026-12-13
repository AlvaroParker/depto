import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import {
	actorAuthenticationErrorResponse,
	databaseErrorResponse,
	forbiddenResponse,
	unsupportedPaymentCurrencyResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { PAYMENT_REVIEW_UNAVAILABLE, PAYMENT_REVIEW_HEADER } from "@/lib/const/payment-proofs";
import { updateShareStatus } from "@/lib/db/expense-shares";
import { deletePaymentProofObjectIfUnreferenced } from "@/lib/services/files";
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
	// A newer tab may have reviewed reusing money. This Worker cannot check that decision.
	if (
		request.headers.has(PAYMENT_REVIEW_HEADER) ||
		(typeof body === "object" && body !== null && "expectedRemainingMinor" in body)
	)
		return NextResponse.json(PAYMENT_REVIEW_UNAVAILABLE, { status: 409 });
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
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	if (result.val.kind === "not_found")
		return NextResponse.json({ message: "No encontramos ese reembolso." }, { status: 404 });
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
	if (result.val.removedProofObjectKey) {
		await deletePaymentProofObjectIfUnreferenced(result.val.removedProofObjectKey);
	}
	return NextResponse.json(result.val.share);
}
