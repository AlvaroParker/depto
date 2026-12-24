import {
	authorizeFormerMember,
	formerTransferErrorResponse,
	readJsonBody,
	transferChangeResponse,
} from "@/lib/api/departure-responses";
import { voidFormerTransfer } from "@/lib/services/former-transfers";
import { VoidTransferSchema } from "@/lib/types/transfer";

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
	const body = await readJsonBody(request, VoidTransferSchema);
	if (!body.ok) return body.response;
	const result = await voidFormerTransfer(authorization.actor, { ...body.data, transferId });
	return result.err ? formerTransferErrorResponse(result.val) : transferChangeResponse(result.val);
}
