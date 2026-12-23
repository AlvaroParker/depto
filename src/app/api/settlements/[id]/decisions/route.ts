import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { agreementResponse } from "@/lib/api/agreement-responses";
import { validationErrorResponse } from "@/lib/api/server";
import { DecisionInput, decideAgreement } from "@/lib/db/settlement-actions";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const parsed = DecisionInput.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	return agreementResponse(
		await decideAgreement(auth.actor, (await params).id, parsed.data.decision),
	);
}
