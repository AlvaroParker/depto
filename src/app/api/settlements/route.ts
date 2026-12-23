import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { agreementResponse } from "@/lib/api/agreement-responses";
import { validationErrorResponse } from "@/lib/api/server";
import { ProposalInput, proposeAgreement } from "@/lib/db/settlement-actions";

export async function POST(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const parsed = ProposalInput.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	return agreementResponse(await proposeAgreement(auth.actor, parsed.data));
}
