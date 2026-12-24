import {
	authorizeFormerMember,
	formerTransferErrorResponse,
	readJsonBody,
	transferChangeResponse,
} from "@/lib/api/departure-responses";
import { applyFormerTransfer } from "@/lib/services/former-transfers";
import { TransferConfirmationSchema } from "@/lib/types/departure";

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
	const body = await readJsonBody(request, TransferConfirmationSchema);
	if (!body.ok) return body.response;
	const result = await applyFormerTransfer(authorization.actor, { ...body.data, transferId });
	return result.err ? formerTransferErrorResponse(result.val) : transferChangeResponse(result.val);
}
