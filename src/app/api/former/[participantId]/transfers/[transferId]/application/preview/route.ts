import { NextResponse } from "next/server";
import { authorizeFormerMember, departureNotFoundResponse } from "@/lib/api/departure-responses";
import { databaseErrorResponse, unsupportedPaymentCurrencyResponse } from "@/lib/api/server";
import { previewFormerApplication } from "@/lib/services/former-transfers";

interface FormerTransferRouteContext {
	params: Promise<{ participantId: string; transferId: string }>;
}

export async function POST(
	request: Request,
	{ params }: FormerTransferRouteContext,
): Promise<Response> {
	const { participantId, transferId } = await params;
	const authorization = await authorizeFormerMember(request, participantId);
	if (!authorization.allowed) return authorization.response;
	const preview = await previewFormerApplication(authorization.actor, transferId);
	if (preview.err) return databaseErrorResponse();
	if (preview.val.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	return preview.val.kind === "preview"
		? NextResponse.json(preview.val)
		: departureNotFoundResponse("No encontramos esa transferencia.");
}
