import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { paymentProofFileResponse } from "@/lib/api/payment-proof-response";
import { databaseErrorResponse } from "@/lib/api/server";
import { findTransferProof } from "@/lib/db/transfer-history";

/** A file attached to a transfer, for the two people it concerns, even after it was voided. */
export async function GET(
	request: Request,
	{ params }: { params: Promise<{ id: string; proofId: string }> },
): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const { id, proofId } = await params;
	if (!/^[1-9]\d{0,14}$/.test(proofId)) return paymentProofFileResponse(null);
	const proof = await findTransferProof(authorization.actor, id, Number(proofId));
	if (proof.err) return databaseErrorResponse();
	return paymentProofFileResponse(proof.val);
}
