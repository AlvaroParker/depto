import { authorizeFormerMember, departureNotFoundResponse } from "@/lib/api/departure-responses";
import { paymentProofFileResponse } from "@/lib/api/payment-proof-response";
import { databaseErrorResponse } from "@/lib/api/server";
import { findFormerTransferProof } from "@/lib/services/former-transfers";

interface FormerProofRouteContext {
	params: Promise<{ participantId: string; proofId: string; transferId: string }>;
}

export async function GET(
	request: Request,
	{ params }: FormerProofRouteContext,
): Promise<Response> {
	const { participantId, proofId, transferId } = await params;
	const authorization = await authorizeFormerMember(request, participantId);
	if (!authorization.allowed) return authorization.response;
	if (!/^[1-9]\d*$/.test(proofId) || !Number.isSafeInteger(Number(proofId)))
		return departureNotFoundResponse("No encontramos ese comprobante.");
	const proof = await findFormerTransferProof(authorization.actor, transferId, Number(proofId));
	return proof.err ? databaseErrorResponse() : paymentProofFileResponse(proof.val);
}
