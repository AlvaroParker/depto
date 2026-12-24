import {
	authorizeFormerMember,
	formerAgreementResponse,
	readJsonBody,
} from "@/lib/api/departure-responses";
import { RedirectDecision, resolveRedirect } from "@/lib/db/redirect-payment";

/** After leaving, an approved transfer may still need to be accounted for, never applied. */
export async function POST(
	request: Request,
	{ params }: { params: Promise<{ agreementId: string; participantId: string }> },
) {
	const { agreementId, participantId } = await params;
	const auth = await authorizeFormerMember(request, participantId);
	if (!auth.allowed) return auth.response;
	const input = await readJsonBody(request, RedirectDecision);
	if (!input.ok) return input.response;
	return formerAgreementResponse(await resolveRedirect(auth.actor, agreementId, input.data));
}
