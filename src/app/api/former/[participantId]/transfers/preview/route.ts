import { NextResponse } from "next/server";
import {
	authorizeFormerMember,
	formerRedirectReviewResponse,
	formerTransferErrorResponse,
	readJsonBody,
} from "@/lib/api/departure-responses";
import { unsupportedPaymentCurrencyResponse } from "@/lib/api/server";
import { previewFormerTransfer } from "@/lib/services/former-transfers";
import { FormerTransferPreviewSchema } from "@/lib/types/departure";

interface FormerRouteContext {
	params: Promise<{ participantId: string }>;
}

/** Shows which of the person's debts an exact amount would pay. It writes nothing. */
export async function POST(request: Request, { params }: FormerRouteContext): Promise<Response> {
	const authorization = await authorizeFormerMember(request, (await params).participantId);
	if (!authorization.allowed) return authorization.response;
	const body = await readJsonBody(request, FormerTransferPreviewSchema);
	if (!body.ok) return body.response;
	const preview = await previewFormerTransfer(authorization.actor, body.data);
	if (preview.err) return formerTransferErrorResponse(preview.val);
	if (preview.val.kind === "redirect_review_required") return formerRedirectReviewResponse();
	if (preview.val.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	return preview.val.kind === "preview"
		? NextResponse.json(preview.val)
		: NextResponse.json(
				{
					code: "INSUFFICIENT_BALANCE",
					message: "El monto supera lo que le debes a esa persona. Revísalo.",
				},
				{ status: 409 },
			);
}
