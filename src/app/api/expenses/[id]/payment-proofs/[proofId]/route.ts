import { authenticateRequestActor } from "@/lib/auth/actor";
import { paymentProofFileResponse } from "@/lib/api/payment-proof-response";
import { actorAuthenticationErrorResponse, databaseErrorResponse } from "@/lib/api/server";
import { findExpensePaymentProof } from "@/lib/db/reimbursements";

interface ExpensePaymentProofRouteContext {
	params: Promise<{ id: string; proofId: string }>;
}

/** Any proof ever attached to the expense, including replaced ones. */
export async function GET(
	request: Request,
	{ params }: ExpensePaymentProofRouteContext,
): Promise<Response> {
	const authenticated = await authenticateRequestActor(request, { requiredScope: "expenses:read" });
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	const { id, proofId } = await params;
	if (!/^[1-9]\d{0,14}$/.test(proofId)) return paymentProofFileResponse(null);
	const proof = await findExpensePaymentProof(authenticated.actor.householdId, id, Number(proofId));
	if (proof.err) return databaseErrorResponse();
	return paymentProofFileResponse(proof.val);
}
